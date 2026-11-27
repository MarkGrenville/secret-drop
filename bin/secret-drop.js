#!/usr/bin/env node
"use strict";
// Secret drop MCP server (stdio). Add it to your agent, e.g.
//   claude mcp add --scope user secret-drop -- node /path/to/secret-drop/bin/secret-drop.js
require("../src/server").runStdio();
