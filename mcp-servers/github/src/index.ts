#!/usr/bin/env node
import { runStdio } from '@aiops/mcp-common';
import { createGithubServer } from './server.js';

await runStdio(createGithubServer(), 'github');
