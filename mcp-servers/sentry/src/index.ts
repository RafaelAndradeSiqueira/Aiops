#!/usr/bin/env node
import { runStdio } from '@aiops/mcp-common';
import { createSentryServer } from './server.js';

await runStdio(createSentryServer(), 'sentry');
