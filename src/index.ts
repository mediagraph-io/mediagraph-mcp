#!/usr/bin/env node
import { runCli } from './cli/index.js';

// Bare invocation preserves existing desktop stdio configuration.
const argv = process.argv.slice(2);
void runCli(argv.length ? argv : ['serve']);
