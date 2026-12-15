import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
  });

  it('/api/v1 (GET)', () => {
    return request(app.getHttpServer())
      .get('/api/v1')
      .expect(200)
      .expect('Hello World!');
  });

  it('keeps health available and account endpoints absent with accounts off', async () => {
    if (process.env.ENABLE_ACCOUNTS === 'true') return;
    await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    await request(app.getHttpServer()).get('/api/v1/me').expect(404);
    await request(app.getHttpServer())
      .get('/api/v1/auth/cilogon/login')
      .expect(404);
    await request(app.getHttpServer()).post('/api/v1/auth/logout').expect(404);
  });

  afterEach(async () => {
    await app.close();
  });
});
