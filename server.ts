import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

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

interface RoutingModelResponse {
  suggestedTaskTitle: string;
  primaryAgentId: string;
  matchScore: number;
  capabilityScore: number;
  availabilityScore: number;
  rationale: string;
  alternatives: RoutingAlternative[];
}

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const VALID_AVAILABILITY = new Set(['available', 'busy', 'offline']);

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function clampScore(value: unknown, fallback: number): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.max(0, Math.min(100, num));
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

      const ai = getGeminiClient();
      const agentIds = new Set(sanitizedAgents.map((a) => a.id));

      const rosterContext = sanitizedAgents
        .map((agent) => {
          const loadPct = Math.round((agent.activeTaskCount / agent.maxConcurrentTasks) * 100);
          return [
            `- ID: ${agent.id}`,
            `  Name: ${agent.name}`,
            `  Role: ${agent.tagline}`,
            `  Description: ${agent.description}`,
            `  Capabilities: ${agent.capabilities.join(', ')}`,
            `  Availability Status: ${agent.availability}`,
            `  Workload: ${agent.activeTaskCount}/${agent.maxConcurrentTasks} active tasks (${loadPct}% capacity)`,
          ].join('\n');
        })
        .join('\n\n');

      const userPrompt = [
        `Task request: "${rawPrompt}"`,
        `Priority: ${priority}`,
        '',
        'Connected assistant agents:',
        rosterContext,
        '',
        'Select the single best agent to own this task and up to 2 runner-up alternatives (if available).',
        'Weigh capability alignment first, then availability status and remaining workload capacity.',
        'Strongly penalize offline agents and heavily penalize agents at or above 100% capacity, especially for high or urgent priority tasks.',
        'Return only agent IDs that appear verbatim in the list above.',
      ].join('\n');

      const responseSchema = {
        type: Type.OBJECT,
        properties: {
          suggestedTaskTitle: {
            type: Type.STRING,
            description: 'Concise 4 to 10 word task title summarizing the user request.',
          },
          primaryAgentId: {
            type: Type.STRING,
            description: 'Exact ID of the recommended primary agent from the roster.',
          },
          matchScore: {
            type: Type.INTEGER,
            description: 'Overall routing fit score from 0 to 100.',
          },
          capabilityScore: {
            type: Type.INTEGER,
            description: 'Skill and specialization alignment score from 0 to 100.',
          },
          availabilityScore: {
            type: Type.INTEGER,
            description: 'Availability and remaining workload capacity score from 0 to 100.',
          },
          rationale: {
            type: Type.STRING,
            description: '1 to 2 crisp sentences explaining why this agent should own the task based on capability and live capacity.',
          },
          alternatives: {
            type: Type.ARRAY,
            description: 'Up to 2 runner-up agents from the roster (excluding primaryAgentId).',
            items: {
              type: Type.OBJECT,
              properties: {
                agentId: {
                  type: Type.STRING,
                  description: 'Exact ID of the alternative agent from the roster.',
                },
                matchScore: {
                  type: Type.INTEGER,
                  description: 'Overall fit score from 0 to 100.',
                },
                tradeoffNote: {
                  type: Type.STRING,
                  description: 'Brief 1-sentence note explaining strengths or capacity trade-off.',
                },
              },
              required: ['agentId', 'matchScore', 'tradeoffNote'],
            },
          },
        },
        required: [
          'suggestedTaskTitle',
          'primaryAgentId',
          'matchScore',
          'capabilityScore',
          'availabilityScore',
          'rationale',
          'alternatives',
        ],
      };

      const systemInstruction =
        'You are Switchboard, an executive AI task dispatcher. Recommend the single best-fit assistant agent for a task based on capabilities, specialization, availability status, and remaining task capacity. Be concise, direct, and grounded strictly in the provided roster.';

      const isTransientError = (err: unknown): boolean => {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          msg.includes('503') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('high demand') ||
          msg.includes('overloaded') ||
          msg.includes('500') ||
          msg.includes('INTERNAL')
        );
      };

      const routingAttempts: { model: string; useThinkingLow: boolean; delayBeforeMs: number }[] = [
        { model: 'gemini-4-hydrogen', useThinkingLow: true, delayBeforeMs: 0 },
        { model: 'gemini-4-hydrogen', useThinkingLow: true, delayBeforeMs: 600 },
        { model: 'gemini-3.5-flash-lite', useThinkingLow: false, delayBeforeMs: 900 },
        { model: 'gemini-3.5-flash-lite', useThinkingLow: false, delayBeforeMs: 1400 },
      ];

      let response = null;
      let lastError: unknown = null;

      for (const attempt of routingAttempts) {
        if (attempt.delayBeforeMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, attempt.delayBeforeMs));
        }
        try {
          response = await ai.models.generateContent({
            model: attempt.model,
            contents: userPrompt,
            config: {
              ...(attempt.useThinkingLow
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
              systemInstruction,
              responseMimeType: 'application/json',
              responseSchema,
            },
          });
          lastError = null;
          break;
        } catch (attemptErr) {
          lastError = attemptErr;
          if (!isTransientError(attemptErr)) {
            throw attemptErr;
          }
          console.warn(
            `Transient error from ${attempt.model}, retrying/failing over...`,
            attemptErr instanceof Error ? attemptErr.message : attemptErr,
          );
        }
      }

      if (!response) {
        throw lastError ?? new Error('Routing model temporarily unavailable.');
      }

      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        return res.status(502).json({
          error: 'The routing model returned an empty response. Please try again.',
        });
      }

      const parsed = JSON.parse(rawText) as RoutingModelResponse;
      if (!parsed.primaryAgentId || !agentIds.has(parsed.primaryAgentId)) {
        return res.status(502).json({
          error: 'The routing model returned an unrecognized agent ID. Please try again.',
        });
      }

      const seenAlts = new Set<string>([parsed.primaryAgentId]);
      const validAlternatives: RoutingAlternative[] = Array.isArray(parsed.alternatives)
        ? parsed.alternatives
            .filter((alt) => alt && typeof alt.agentId === 'string' && agentIds.has(alt.agentId) && !seenAlts.has(alt.agentId))
            .slice(0, 2)
            .map((alt) => {
              seenAlts.add(alt.agentId);
              return {
                agentId: alt.agentId,
                matchScore: clampScore(alt.matchScore, 70),
                tradeoffNote: String(alt.tradeoffNote ?? '').trim().slice(0, 220),
              };
            })
        : [];

      return res.json({
        suggestedTaskTitle: String(parsed.suggestedTaskTitle || rawPrompt).trim().slice(0, 160),
        primaryAgentId: parsed.primaryAgentId,
        matchScore: clampScore(parsed.matchScore, 85),
        capabilityScore: clampScore(parsed.capabilityScore, 85),
        availabilityScore: clampScore(parsed.availabilityScore, 85),
        rationale: String(parsed.rationale || '').trim().slice(0, 500),
        alternatives: validAlternatives,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected routing error.';
      console.error('Error in POST /api/route-task:', error);

      if (message.includes('API_KEY_INVALID') || message.includes('PERMISSION_DENIED')) {
        return res.status(403).json({
          error: 'Gemini API authentication failed. Please check the API key in Settings > Secrets.',
        });
      }
      if (message.includes('RESOURCE_EXHAUSTED') || message.includes('429')) {
        return res.status(429).json({
          error: 'Routing quota reached. Please wait a moment and try again.',
        });
      }
      if (message.includes('503') || message.includes('UNAVAILABLE') || message.includes('high demand')) {
        return res.status(503).json({
          error: 'The routing AI service is temporarily experiencing high demand. Please click Retry in a few seconds.',
        });
      }
      return res.status(500).json({
        error: `Unable to route task right now: ${message}`,
      });
    }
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
