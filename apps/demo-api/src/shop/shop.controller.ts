import { Controller, Get, Inject, Post, Query } from '@nestjs/common';
import { ShopService } from './shop.service.js';

@Controller()
export class ShopController {
  constructor(@Inject(ShopService) private readonly shop: ShopService) {}

  @Get('api/checkout')
  checkout(@Query('customerId') customerId?: string) {
    return this.shop.checkout(Number(customerId ?? 1));
  }

  @Get('api/orders')
  orders(@Query('customerId') customerId?: string, @Query('q') search?: string) {
    return this.shop.listOrders(Number(customerId ?? 1), search);
  }

  @Post('api/orders/export')
  exportOrders() {
    return this.shop.exportOrders();
  }

  @Get('api/catalog')
  catalog() {
    return this.shop.catalog();
  }

  @Get('api/shipping/quote')
  shipping() {
    return this.shop.shippingQuote(`http://127.0.0.1:${process.env.DEMO_API_PORT ?? 4000}`);
  }

  @Get('deps/carrier-api/quote')
  carrier() {
    return this.shop.carrierApi();
  }

  @Post('api/inventory/transfer')
  transfer(@Query('direction') direction?: string) {
    return this.shop.transferStock(direction === 'backward' ? 'backward' : 'forward');
  }
}
