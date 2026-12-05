#!/usr/bin/env node
import { runStdio } from '@aiops/mcp-common';
import { createRecoveryServer } from './server.js';

await runStdio(createRecoveryServer(), 'recovery');
