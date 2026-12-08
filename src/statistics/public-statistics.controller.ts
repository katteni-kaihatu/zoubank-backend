import { Controller, Get, Header, Query } from '@nestjs/common';
import { PublicStatisticsService } from './public-statistics.service';

@Controller('statistics')
export class PublicStatisticsController {
  constructor(private readonly statisticsService: PublicStatisticsService) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  statistics(@Query() query: Record<string, unknown>) {
    return this.statisticsService.statistics(query);
  }
}
