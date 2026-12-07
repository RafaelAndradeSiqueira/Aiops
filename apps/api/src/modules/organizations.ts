import { Body, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiTags } from '@nestjs/swagger';
import { ROLES, ROLE_RANK, type Role } from '@aiops/shared-types';
import { IsEmail, IsIn } from 'class-validator';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService } from '../common/audit.service.js';
import { PrismaService } from '../common/prisma.service.js';

export class AddMemberDto {
  @ApiProperty() @IsEmail() email: string;
  @ApiProperty({ enum: ROLES }) @IsIn(ROLES) role: Role;
}

export class UpdateMemberDto {
  @ApiProperty({ enum: ROLES }) @IsIn(ROLES) role: Role;
}

@ApiTags('organizations')
@ApiBearerAuth()
@Controller('organizations/current')
export class OrganizationsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get()
  get(@Ctx() requestContext: RequestContext) {
    return this.prisma.client.organization.findUniqueOrThrow({
      where: { id: requestContext.organizationId },
      select: { id: true, name: true, slug: true, dataRetentionDays: true, createdAt: true },
    });
  }

  @Get('members')
  members(@Ctx() requestContext: RequestContext) {
    return this.prisma.client.organizationMember.findMany({
      where: { organizationId: requestContext.organizationId },
      select: { id: true, role: true, createdAt: true, user: { select: { id: true, email: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  @Post('members')
  @RequirePermission('members:manage')
  async add(@Ctx() requestContext: RequestContext, @Body() dto: AddMemberDto) {
    if (ROLE_RANK[dto.role] > ROLE_RANK[requestContext.role]) throw new ForbiddenException('Não é possível conceder papel superior ao seu');
    const user = await this.prisma.client.user.findUnique({ where: { email: dto.email.toLowerCase() } });

    if (!user) throw new NotFoundException('Usuário não encontrado (ele precisa se registrar antes)');
    const member = await this.prisma.client.organizationMember.create({
      data: { organizationId: requestContext.organizationId, userId: user.id, role: dto.role },
    });

    await this.audit.log(requestContext, 'member.added', 'organization_member', member.id, { email: user.email, role: dto.role });

    return member;
  }

  @Patch('members/:id')
  @RequirePermission('members:manage')
  async update(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateMemberDto) {
    const member = await this.prisma.client.organizationMember.findFirst({ where: { id, organizationId: requestContext.organizationId } });

    if (!member) throw new NotFoundException('Membro não encontrado');
    if (ROLE_RANK[dto.role] > ROLE_RANK[requestContext.role] || ROLE_RANK[member.role as Role] > ROLE_RANK[requestContext.role])
      throw new ForbiddenException('Hierarquia de papéis não permite esta alteração');

    if (member.role === 'OWNER' && dto.role !== 'OWNER') {
      const owners = await this.prisma.client.organizationMember.count({ where: { organizationId: requestContext.organizationId, role: 'OWNER' } });

      if (owners <= 1) throw new ForbiddenException('A organização precisa de ao menos um OWNER');
    }

    const updated = await this.prisma.client.organizationMember.update({ where: { id }, data: { role: dto.role } });

    await this.audit.log(requestContext, 'member.role_changed', 'organization_member', id, { from: member.role, to: dto.role });

    return updated;
  }
}
