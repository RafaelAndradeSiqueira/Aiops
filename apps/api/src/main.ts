import { createApp } from './app.js';
import { env } from './common/config.js';
import { logger } from './common/logger.js';

const app = await createApp();

await app.listen(env.API_PORT);
logger.info({ port: env.API_PORT }, 'AIOps API pronta (Swagger em /docs)');
