import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { PrismaService } from '../prisma/prisma.service';

/**
 * 02.12.2026 — проверка готовности для Railway (railway.json → healthcheckPath).
 *
 * Без неё Railway при каждом выкате переключал сайт на новый сервер сразу после
 * старта контейнера, а тот ещё минуту-две делал `prisma db push` и сиды до
 * `listen` — всё это время сайт получал 502, и форма заявки на grantchina.tj
 * показывала «Failed to fetch». Теперь старый сервер работает, пока новый не
 * ответит здесь 200 (и база доступна).
 *
 * Без входа и без данных: только «жив» и время запуска (по нему видно, был ли
 * перезапуск, когда что-то сломалось).
 */
@SkipThrottle()
@Controller('health')
export class HealthController {
  private readonly startedAt = new Date().toISOString();

  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async health() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      throw new ServiceUnavailableException({ ok: false, db: false });
    }
    return { ok: true, startedAt: this.startedAt };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
