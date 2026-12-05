#!/usr/bin/env node
import { runStdio } from '@aiops/mcp-common';
import { createObservabilityServer } from './server.js';

await runStdio(createObservabilityServer(), 'observability');
