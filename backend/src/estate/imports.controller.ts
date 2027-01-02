import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { EstateGuard } from './estate.guard';
import { Actor } from './rules';
import type { ImportInput } from './imports.service';
import { ImportsService } from './imports.service';
@Controller('admin/imports')
@UseGuards(EstateGuard)
export class ImportsController {
  constructor(private imports: ImportsService) {}
  @Post('processor') processor(
    @Req() r: { user: Actor },
    @Body() b: ImportInput,
  ) {
    return this.imports.setProcessor(r.user, b);
  }
  @Get('lcdj/status') lcdjStatus(@Req() r: { user: Actor }) {
    return this.imports.lcdjStatus(r.user);
  }
  @Post('lcdj/install') install(@Req() r: { user: Actor }) {
    return this.imports.installLcdj(r.user);
  }
  @Get() overview(@Req() r: { user: Actor }) {
    return this.imports.overview(r.user);
  }
  @Post('sources') create(@Req() r: { user: Actor }, @Body() b: ImportInput) {
    return this.imports.saveSource(r.user, b);
  }
  @Patch('sources/:id') save(
    @Req() r: { user: Actor },
    @Param('id') id: string,
    @Body() b: ImportInput,
  ) {
    return this.imports.saveSource(r.user, b, id);
  }
  @Get('sources/:id') details(
    @Req() r: { user: Actor },
    @Param('id') id: string,
    @Query('page') page: number,
  ) {
    return this.imports.details(r.user, id, page);
  }
  @Post('sources/:id/items') add(
    @Req() r: { user: Actor },
    @Param('id') id: string,
    @Body() b: ImportInput,
  ) {
    return this.imports.addItem(r.user, id, b);
  }
  @Patch('items/:id') status(
    @Req() r: { user: Actor },
    @Param('id') id: string,
    @Body() b: ImportInput,
  ) {
    return this.imports.itemStatus(r.user, id, b);
  }
  @Post('sources/:id/trial') trial(
    @Req() r: { user: Actor },
    @Param('id') id: string,
    @Body() b: ImportInput,
  ) {
    return this.imports.trial(r.user, id, b);
  }
  @Post('sources/:id/discovery') discovery(
    @Req() r: { user: Actor },
    @Param('id') id: string,
  ) {
    return this.imports.discovery(r.user, id);
  }
}
