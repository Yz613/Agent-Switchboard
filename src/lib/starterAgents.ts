import { AgentAccentColor, AgentFormValues, AvailabilityStatus } from '../types';
import { ROUTING_GUIDANCE } from './routingGuidance';

export interface StarterAgentTemplate extends AgentFormValues {
  slugId: string;
}

export const STARTER_AGENTS: StarterAgentTemplate[] = [
  {
    slugId: 'grokbot',
    name: 'Grokbot',
    tagline: 'Fast answers and a second opinion. Replies here with an xAI API key; otherwise opens grok.com.',
    description: ROUTING_GUIDANCE.grokbot,
    capabilities: [
      'Fast Answers',
      'Brainstorming',
      'Second Opinion',
    ],
    availability: 'available',
    maxConcurrentTasks: 5,
    accentColor: 'blue',
    endpointUrl: 'https://grok.com/?q={{prompt}}',
    connectionType: 'web_launch',
    provider: 'xai',
    model: 'grok-3-mini',
  },
  {
    slugId: 'muse',
    name: 'Muse',
    tagline: 'Writing and advice. Opens in Muse; the result stays there.',
    description: ROUTING_GUIDANCE.muse,
    capabilities: ['Drafting', 'Writing', 'Research Summaries', 'Advice'],
    availability: 'available',
    maxConcurrentTasks: 4,
    accentColor: 'violet',
    endpointUrl: 'https://muse.ai/chat?prompt={{prompt}}',
    connectionType: 'web_launch',
  },
  {
    slugId: 'fo',
    name: 'Fo',
    tagline: 'Buys, books, calls, and emails — approval before any spend.',
    description: ROUTING_GUIDANCE.fo,
    capabilities: ['Purchases', 'Bookings', 'Phone Calls', 'Email Errands'],
    availability: 'available',
    maxConcurrentTasks: 3,
    accentColor: 'rose',
    endpointUrl: 'https://mcp.api.wajo.ai/fo',
    connectionType: 'mcp',
  },
  {
    slugId: 'himalayas',
    name: 'Himalayas',
    tagline: 'Remote job search. Does not apply or contact employers.',
    description: ROUTING_GUIDANCE.jobs,
    capabilities: ['Job Search', 'Remote Roles', 'Listing Rank'],
    availability: 'available',
    maxConcurrentTasks: 4,
    accentColor: 'emerald',
    endpointUrl: 'https://mcp.himalayas.app/mcp',
    connectionType: 'mcp',
  },
  {
    slugId: 'rss-news',
    name: 'RSS News',
    tagline: 'News and RSS search, one-off or as a Switchboard monitor.',
    description: ROUTING_GUIDANCE.news,
    capabilities: ['News Search', 'RSS Feeds', 'News Summary'],
    availability: 'available',
    maxConcurrentTasks: 4,
    accentColor: 'amber',
    endpointUrl: 'https://rssfeedmcp.dev/mcp',
    connectionType: 'mcp',
  },
  {
    slugId: 'instinct',
    name: 'Instinct',
    tagline: 'Rapid triage, priority calls, and high-stakes decision framing',
    description:
      'Built for rapid judgment under ambiguity—evaluates incoming escalations, spots blockers early, compares trade-offs, and proposes clear next steps fast.',
    capabilities: [
      'Rapid Triage',
      'Decision Framing',
      'Risk Assessment',
      'Priority Sorting',
      'Incident Response',
    ],
    availability: 'available',
    maxConcurrentTasks: 6,
    accentColor: 'amber',
    endpointUrl: '',
    connectionType: 'none',
  },
  {
    slugId: 'forge',
    name: 'Forge',
    tagline: 'Engineering specs, code review, and workflow automation',
    description:
      'Handles architecture reviews, debugging plans, API integration specs, script automation, and structured pull-request checklists for engineering deliverables.',
    capabilities: [
      'Code Review',
      'System Architecture',
      'Debugging',
      'API Specs',
      'Automation Scripts',
    ],
    availability: 'busy',
    maxConcurrentTasks: 3,
    accentColor: 'emerald',
    endpointUrl: '',
    connectionType: 'none',
  },
  {
    slugId: 'ledger',
    name: 'Ledger',
    tagline: 'Structured operations, budgeting, and compliance checklists',
    description:
      'Organizes financial models, vendor comparisons, quarterly OKR tracking, contract review checklists, and repeatable operational SOPs with strict accuracy.',
    capabilities: [
      'Financial Modeling',
      'Vendor Evaluation',
      'Operations SOPs',
      'Data Hygiene',
      'Compliance Review',
    ],
    availability: 'available',
    maxConcurrentTasks: 4,
    accentColor: 'slate',
    endpointUrl: '',
    connectionType: 'none',
  },
];

export const EXAMPLE_ROUTING_PROMPTS: { label: string; prompt: string; priority: 'medium' | 'high' | 'urgent' }[] = [
  {
    label: 'Job, news, and an order',
    prompt: 'Find me a new job, monitor news about X, and order Y on Amazon',
    priority: 'high',
  },
  {
    label: 'Draft a cover letter',
    prompt: 'Draft me a cover letter for a staff product role.',
    priority: 'medium',
  },
  {
    label: 'Escalate checkout outage',
    prompt: 'Urgent triage: checkout webhook failures spiked 18% in the last hour—rank immediate mitigation options and assign owners.',
    priority: 'urgent',
  },
  {
    label: 'Q4 vendor spend audit',
    prompt: 'Compare our SaaS vendor renewals for Q4 and build a structured cost-reduction checklist for finance review.',
    priority: 'medium',
  },
];

export const ACCENT_SWATCHES: Record<
  AgentAccentColor,
  { monogramBg: string; monogramText: string; border: string; label: string }
> = {
  blue: {
    monogramBg: 'bg-blue-50',
    monogramText: 'text-blue-700',
    border: 'border-blue-200',
    label: 'Cobalt',
  },
  emerald: {
    monogramBg: 'bg-emerald-50',
    monogramText: 'text-emerald-700',
    border: 'border-emerald-200',
    label: 'Emerald',
  },
  amber: {
    monogramBg: 'bg-amber-50',
    monogramText: 'text-amber-700',
    border: 'border-amber-200',
    label: 'Amber',
  },
  violet: {
    monogramBg: 'bg-violet-50',
    monogramText: 'text-violet-700',
    border: 'border-violet-200',
    label: 'Violet',
  },
  rose: {
    monogramBg: 'bg-rose-50',
    monogramText: 'text-rose-700',
    border: 'border-rose-200',
    label: 'Rose',
  },
  slate: {
    monogramBg: 'bg-slate-100',
    monogramText: 'text-slate-700',
    border: 'border-slate-200',
    label: 'Slate',
  },
};

export const AVAILABILITY_META: Record<
  AvailabilityStatus,
  { label: string; textClass: string; barClass: string }
> = {
  available: {
    label: 'Available',
    textClass: 'text-emerald-700',
    barClass: 'bg-emerald-600',
  },
  busy: {
    label: 'Busy',
    textClass: 'text-amber-700',
    barClass: 'bg-amber-600',
  },
  offline: {
    label: 'Offline',
    textClass: 'text-red-700',
    barClass: 'bg-red-600',
  },
};

export function sanitizeAgentForm(values: AgentFormValues): AgentFormValues {
  const cleanedCaps = values.capabilities
    .map((cap) => cap.trim().slice(0, 40))
    .filter((cap) => cap.length > 0)
    .slice(0, 12);

  const cleanUrl = values.endpointUrl.trim().slice(0, 300);
  const resolvedType =
    values.connectionType === 'api'
      ? 'api'
      : !cleanUrl
        ? 'none'
        : values.connectionType === 'webhook'
          ? 'webhook'
          : values.connectionType === 'mcp'
            ? 'mcp'
            : 'web_launch';

  const model = values.model?.trim().slice(0, 120) || '';
  const systemPrompt = values.systemPrompt?.trim().slice(0, 2000) || '';

  return {
    name: values.name.trim().slice(0, 60),
    tagline: values.tagline.trim().slice(0, 120),
    description: values.description.trim().slice(0, 600),
    capabilities: cleanedCaps.length > 0 ? cleanedCaps : ['General Assistance'],
    availability: values.availability,
    maxConcurrentTasks: Math.max(1, Math.min(20, Math.round(Number(values.maxConcurrentTasks) || 4))),
    accentColor: values.accentColor,
    endpointUrl: cleanUrl,
    connectionType: resolvedType,
    ...(values.provider ? { provider: values.provider } : {}),
    ...(model ? { model } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
  };
}
