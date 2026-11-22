import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { EstateGuard } from './estate.guard';
import { Actor } from './rules';
import { PropertyEditorDraftsService } from './property-editor-drafts.service';
@Controller('manage/property-drafts')
@UseGuards(EstateGuard)
export class PropertyEditorDraftsController {
  constructor(private drafts: PropertyEditorDraftsService) {}
  @Get('current') current(@Req() req: { user: Actor }) {
    return this.drafts.current(req.user);
  }
  @Get(':id') get(@Req() req: { user: Actor }, @Param('id') id: string) {
    return this.drafts.get(req.user, id);
  }
  @Put(':id') save(
    @Req() req: { user: Actor },
    @Param('id') id: string,
    @Body() body: { revision?: unknown; payload?: unknown },
  ) {
    return this.drafts.save(req.user, id, body);
  }
  @Delete(':id') discard(
    @Req() req: { user: Actor },
    @Param('id') id: string,
    @Body() body: { revision?: unknown },
  ) {
    return this.drafts.discard(req.user, id, body.revision);
  }
}
