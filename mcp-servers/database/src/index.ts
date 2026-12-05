#!/usr/bin/env node
import { runStdio } from '@aiops/mcp-common';
import { createDatabaseServer } from './server.js';

await runStdio(createDatabaseServer(), 'database');
