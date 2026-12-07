import { Body, ConflictException, Controller, Get, HttpCode, Inject, Post, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiBearerAuth, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import bcrypt from 'bcryptjs';
import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { CurrentUser, NoTenant, Public } from '../common/context.js';
import { PrismaService } from '../common/prisma.service.js';

const TIMING_SAFE_DUMMY_HASH = '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvali';

export class LoginDto {
  @ApiProperty({ example: 'owner@aiops.local' }) @IsEmail() email: string;
  @ApiProperty() @IsString() @MinLength(8) @MaxLength(200) password: string;
}

export class RegisterDto {
  @ApiProperty() @IsEmail() email: string;
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(100) name: string;
  @ApiProperty() @IsString() @MinLength(10) @MaxLength(200) password: string;
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(100) organizationName: string;
  @ApiProperty({ example: 'minha-org' }) @Matches(/^[a-z0-9-]{3,40}$/) organizationSlug: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JwtService) private readonly jwt: JwtService,
  ) {}

  private async session(user: { id: string; email: string; name: string }) {
    const memberships = await this.prisma.client.organizationMember.findMany({
      where: { userId: user.id },
      include: { organization: { select: { id: true, name: true, slug: true } } },
      orderBy: { createdAt: 'asc' },
    });

    return {
      accessToken: await this.jwt.signAsync({ sub: user.id, email: user.email }),
      user: { id: user.id, email: user.email, name: user.name },
      organizations: memberships.map((membership) => ({ ...membership.organization, role: membership.role })),
    };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: LoginDto) {
    const user = await this.prisma.client.user.findUnique({ where: { email: dto.email.toLowerCase() } });
    const passwordMatches = await bcrypt.compare(dto.password, user?.passwordHash ?? TIMING_SAFE_DUMMY_HASH);

    if (!user || !passwordMatches) throw new UnauthorizedException('Credenciais inválidas');

    return this.session(user);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('register')
  async register(@Body() dto: RegisterDto) {
    const email = dto.email.toLowerCase();

    if (await this.prisma.client.user.findUnique({ where: { email } })) throw new ConflictException('E-mail já cadastrado');
    if (await this.prisma.client.organization.findUnique({ where: { slug: dto.organizationSlug } })) throw new ConflictException('Slug de organização em uso');
    const passwordHash = await bcrypt.hash(dto.password, 12);
    const user = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { email, name: dto.name, passwordHash } });
      const organization = await tx.organization.create({ data: { name: dto.organizationName, slug: dto.organizationSlug } });

      await tx.organizationMember.create({ data: { organizationId: organization.id, userId: created.id, role: 'OWNER' } });
      await tx.auditLog.create({
        data: {
          organizationId: organization.id,
          actorType: 'USER',
          actorId: created.id,
          action: 'organization.created',
          resourceType: 'organization',
          resourceId: organization.id,
        },
      });

      return created;
    });

    return this.session(user);
  }

  @ApiBearerAuth()
  @NoTenant()
  @Get('me')
  async me(@CurrentUser() current: { userId: string }) {
    const user = await this.prisma.client.user.findUniqueOrThrow({ where: { id: current.userId } });
    const session = await this.session(user);

    return { user: session.user, organizations: session.organizations };
  }
}
