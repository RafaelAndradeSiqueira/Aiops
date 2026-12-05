#!/usr/bin/env node
import { runStdio } from '@aiops/mcp-common';
import { createLogsServer } from './server.js';

await runStdio(createLogsServer(), 'logs');
