import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { callMcpTool, discoverMcpTools } from './src/lib/mcpProxy.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface AgentRoutingInput {
  id: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  availability: 'available' | 'busy' | 'offline';
  activeTaskCount: number;
  maxConcurrentTasks: number;
}

interface RouteTaskRequestBody {
  prompt?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  agents?: AgentRoutingInput[];
}

interface RoutingAlternative {
  agentId: string;
  matchScore: number;
  tradeoffNote: string;
}

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const VALID_AVAILABILITY = new Set(['available', 'busy', 'offline']);

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'before', 'by', 'can', 'do', 'for', 'from',
  'help', 'i', 'in', 'into', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'please',
  'should', 'that', 'the', 'this', 'to', 'us', 'we', 'with', 'you', 'your',
]);

const TERM_GROUPS = [
  ['research', 'researching', 'investigate', 'investigation', 'analyze', 'analysis', 'competitive', 'market', 'source', 'sourcing', 'fact', 'verify', 'verification'],
  ['writing', 'write', 'draft', 'copy', 'copywriting', 'editorial', 'polish', 'announcement', 'email', 'narrative', 'storytelling'],
  ['engineering', 'engineer', 'code', 'coding', 'bug', 'debug', 'api', 'architecture', 'script', 'automation', 'pull', 'request', 'test', 'technical'],
  ['planning', 'plan', 'planning', 'roadmap', 'strategy', 'prioritize', 'priority', 'sprint', 'project'],
  ['finance', 'financial', 'budget', 'budgeting', 'cost', 'spend', 'audit', 'vendor', 'pricing', 'compliance'],
  ['operations', 'operational', 'workflow', 'process', 'sop', 'checklist', 'organize', 'organization'],
  ['decision', 'decide', 'decision', 'triage', 'risk', 'incident', 'escalation', 'mitigation'],
  ['data', 'dataset', 'spreadsheet', 'metrics', 'statistics', 'quantitative', 'modeling'],
];

const TERM_TO_GROUP = new Map<string, string>();
for (const group of TERM_GROUPS) {
  const canonical = group[0];
  for (const term of group) TERM_TO_GROUP.set(term, canonical);
}

function termsFor(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
      .map((word) => TERM_TO_GROUP.get(word) ?? word),
  );
}

function routeLocally(prompt: string, priority: string, agents: AgentRoutingInput[]) {
  const taskTerms = termsFor(prompt);
  const urgent = priority === 'high' || priority === 'urgent';
  const eligible = agents.filter((agent) => agent.availability !== 'offline');
  const candidates = eligible.length > 0 ? eligible : agents;
  const ranked = candidates.map((agent) => {
    const capabilityTerms = termsFor(agent.capabilities.join(' '));
    const profileTerms = termsFor(`${agent.name} ${agent.tagline} ${agent.description}`);
    const capabilityHits = [...taskTerms].filter((term) => capabilityTerms.has(term));
    const profileHits = [...taskTerms].filter((term) => profileTerms.has(term));
    const capabilityScore = taskTerms.size
      ? Math.round(Math.min(100, (capabilityHits.length / Math.max(2, taskTerms.size * 0.45)) * 100))
      : 0;
    const profileScore = taskTerms.size
      ? Math.round(Math.min(100, (profileHits.length / Math.max(3, taskTerms.size * 0.7)) * 100))
      : 0;
    const workload = agent.activeTaskCount / Math.max(1, agent.maxConcurrentTasks);
    const availabilityScore = agent.availability === 'offline'
      ? 0
      : Math.max(5, Math.round((agent.availability === 'busy' ? 72 : 100) - Math.min(70, workload * 55)));
    const matchScore = Math.round(25 + capabilityScore * (urgent ? 0.42 : 0.45)
      + profileScore * (urgent ? 0.18 : 0.2) + availabilityScore * (urgent ? 0.15 : 0.1));
    return { agent, capabilityScore, profileScore, availabilityScore, matchScore, hits: capabilityHits };
  }).sort((a, b) => b.matchScore - a.matchScore || b.availabilityScore - a.availabilityScore || a.agent.name.localeCompare(b.agent.name));

  const best = ranked[0];
  const matchedSkills = best.hits.slice(0, 3);
  const rationale = matchedSkills.length
    ? `${best.agent.name} matches ${matchedSkills.join(', ')} and has ${best.agent.availability} capacity (${best.agent.activeTaskCount}/${best.agent.maxConcurrentTasks} active tasks).`
    : `${best.agent.name} is the best available fit based on its role and current workload.`;
  const alternatives = ranked.slice(1, 3).map((candidate): RoutingAlternative => ({
    agentId: candidate.agent.id,
    matchScore: candidate.matchScore,
    tradeoffNote: candidate.hits.length
      ? `Also matches ${candidate.hits.slice(0, 2).join(', ')}.`
      : `${candidate.agent.availability} with ${candidate.agent.activeTaskCount}/${candidate.agent.maxConcurrentTasks} active tasks.`,
  }));

  return {
    suggestedTaskTitle: prompt.split(/\s+/).slice(0, 10).join(' ').replace(/[.!?]+$/, '').slice(0, 100),
    primaryAgentId: best.agent.id,
    matchScore: Math.min(100, best.matchScore),
    capabilityScore: Math.round(best.capabilityScore * 0.8 + best.profileScore * 0.2),
    availabilityScore: best.availabilityScore,
    rationale,
    alternatives,
  };
}

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/route-task', async (req, res) => {
    try {
      const body = (req.body ?? {}) as RouteTaskRequestBody;
      const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
        ? body.priority
        : 'medium';

      if (!rawPrompt || rawPrompt.length > 1000) {
        return res.status(400).json({
          error: 'Please enter a task description between 1 and 1,000 characters.',
        });
      }

      if (!Array.isArray(body.agents) || body.agents.length === 0) {
        return res.status(400).json({
          error: 'Connect at least one assistant agent before routing a task.',
        });
      }

      const sanitizedAgents: AgentRoutingInput[] = body.agents.slice(0, 50).map((agent) => ({
        id: String(agent.id ?? '').slice(0, 128),
        name: String(agent.name ?? '').slice(0, 60),
        tagline: String(agent.tagline ?? '').slice(0, 120),
        description: String(agent.description ?? '').slice(0, 600),
        capabilities: Array.isArray(agent.capabilities)
          ? agent.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40))
          : [],
        availability: VALID_AVAILABILITY.has(agent.availability) ? agent.availability : 'available',
        activeTaskCount: Math.max(0, Math.min(999, Number(agent.activeTaskCount) || 0)),
        maxConcurrentTasks: Math.max(1, Math.min(20, Number(agent.maxConcurrentTasks) || 4)),
      })).filter((a) => a.id.length > 0 && a.name.length > 0);

      if (sanitizedAgents.length === 0) {
        return res.status(400).json({
          error: 'No valid assistant agents were supplied for routing.',
        });
      }

      const recommendation = routeLocally(rawPrompt, priority, sanitizedAgents);
      return res.json(recommendation);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected routing error.';
      console.error('Error in POST /api/route-task:', error);
      return res.status(500).json({
        error: `Unable to route task right now: ${message}`,
      });
    }
  });

  app.post('/api/mcp/discover', async (req, res) => {
    const body = (req.body ?? {}) as { endpointUrl?: string; token?: string };
    const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl : '';
    const token = typeof body.token === 'string' ? body.token : undefined;
    const discovered = await discoverMcpTools({ endpointUrl, token });
    return res.status(discovered.ok ? 200 : 502).json(discovered);
  });

  app.post('/api/mcp/call', async (req, res) => {
    const body = (req.body ?? {}) as {
      endpointUrl?: string;
      token?: string;
      toolName?: string;
      arguments?: Record<string, unknown>;
    };
    const called = await callMcpTool({
      endpointUrl: typeof body.endpointUrl === 'string' ? body.endpointUrl : '',
      token: typeof body.token === 'string' ? body.token : undefined,
      toolName: typeof body.toolName === 'string' ? body.toolName : '',
      arguments: body.arguments && typeof body.arguments === 'object' ? body.arguments : {},
    });
    return res.status(called.ok ? 200 : 502).json(called);
  });

  app.post('/api/dispatch-webhook', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        endpointUrl?: string;
        agentName?: string;
        taskTitle?: string;
        prompt?: string;
        priority?: string;
        matchScore?: number;
        isTest?: boolean;
      };

      const rawUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      if (!rawUrl || rawUrl.length > 300) {
        return res.status(400).json({ error: 'A valid HTTPS webhook URL is required.' });
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return res.status(400).json({ error: 'Invalid webhook URL format.' });
      }

      if (parsedUrl.protocol !== 'https:') {
        return res.status(400).json({ error: 'Webhook endpoints must use https://.' });
      }

      const host = parsedUrl.hostname.toLowerCase();
      const isBlockedHost =
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);

      if (isBlockedHost) {
        return res.status(400).json({
          error: 'Private network and localhost webhook targets are not permitted.',
        });
      }

      const isTest = Boolean(body.isTest);
      const payload = isTest
        ? {
            event: 'switchboard.connection.test',
            agentName: String(body.agentName || 'Assistant Agent').slice(0, 60),
            message: 'Connection verified from Switchboard.',
            sentAt: new Date().toISOString(),
          }
        : {
            event: 'switchboard.task.dispatched',
            agentName: String(body.agentName || 'Assistant Agent').slice(0, 60),
            task: {
              title: String(body.taskTitle || 'Assigned Task').slice(0, 160),
              prompt: String(body.prompt || '').slice(0, 1000),
              priority: String(body.priority || 'medium'),
              matchScore: typeof body.matchScore === 'number' ? body.matchScore : null,
            },
            // Include `text` and `content` aliases so Slack/Discord/Zapier webhooks render cleanly out of the box
            text: `[Switchboard -> ${String(body.agentName || 'Agent').slice(0, 60)}] ${String(body.taskTitle || 'Task').slice(0, 160)}\n${String(body.prompt || '').slice(0, 1000)}`,
            content: `[Switchboard -> ${String(body.agentName || 'Agent').slice(0, 60)}] ${String(body.taskTitle || 'Task').slice(0, 160)}\n${String(body.prompt || '').slice(0, 1000)}`,
            sentAt: new Date().toISOString(),
          };

      const upstream = await fetch(parsedUrl.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Switchboard-Webhook/1.0',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });

      if (!upstream.ok) {
        const snippet = (await upstream.text().catch(() => '')).slice(0, 180);
        return res.status(502).json({
          error: `Endpoint returned HTTP ${upstream.status}${snippet ? `: ${snippet}` : ''}`,
          statusCode: upstream.status,
        });
      }

      return res.json({
        ok: true,
        statusCode: upstream.status,
        message: isTest
          ? `Webhook responded with HTTP ${upstream.status}.`
          : `Dispatched to ${String(body.agentName || 'agent')} (HTTP ${upstream.status}).`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to reach webhook endpoint.';
      return res.status(502).json({
        error: `Webhook delivery failed: ${message}`,
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Switchboard server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Switchboard server:', err);
  process.exit(1);
});
