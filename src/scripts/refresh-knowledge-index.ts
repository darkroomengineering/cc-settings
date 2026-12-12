#!/usr/bin/env bun
// SessionStart warms the note index in the background when its six-hour cache expires.
import { refreshKnowledgeIndex } from "../lib/knowledge-index.ts";

await refreshKnowledgeIndex().catch(() => {});
