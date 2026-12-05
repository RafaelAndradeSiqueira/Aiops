#!/usr/bin/env node
import { runStdio } from '@aiops/mcp-common';
import { createDeploymentServer } from './server.js';

await runStdio(createDeploymentServer(), 'deployment');
