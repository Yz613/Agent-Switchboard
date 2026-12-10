import { AgentAccentColor, AgentFormValues, AvailabilityStatus } from '../types';

export interface StarterAgentTemplate extends AgentFormValues {
  slugId: string;
}

export const STARTER_AGENTS: StarterAgentTemplate[] = [
  {
    slugId: 'grokbot',
    name: 'Grokbot',
    tagline: 'Real-time research, technical synthesis, and competitive intelligence',
    description:
      'Excels at gathering fast context, dissecting complex technical documentation, comparing market trends, and producing concise executive briefings with verified reasoning.',
    capabilities: [
      'Deep Research',
      'Market Intelligence',
      'Technical Synthesis',
      'Fact Verification',
      'Executive Briefs',
    ],
    availability: 'available',
    maxConcurrentTasks: 5,
    accentColor: 'blue',
    endpointUrl: 'https://grok.com/?q={{prompt}}',
    connectionType: 'web_launch',
  },
  {
    slugId: 'muse',
    name: 'Muse',
    tagline: 'Creative direction, product storytelling, and editorial copywriting',
    description:
      'Specializes in narrative framing, launch announcements, brand messaging, campaign concepts, and polishing rough notes into compelling written artifacts.',
    capabilities: [
      'Copywriting',
      'Brand Strategy',
      'Creative Ideation',
      'Launch Messaging',
      'Editorial Polish',
    ],
    availability: 'available',
    maxConcurrentTasks: 4,
    accentColor: 'violet',
    endpointUrl: '',
    connectionType: 'none',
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
    label: 'Competitive landscape brief',
    prompt: 'Analyze the top three enterprise workflow automation competitors and summarize pricing and positioning gaps before Thursday.',
    priority: 'high',
  },
  {
    label: 'Launch narrative & email',
    prompt: 'Draft a crisp product launch announcement and customer email highlighting our new real-time workspace sync.',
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
    !cleanUrl
      ? 'none'
      : values.connectionType === 'webhook'
        ? 'webhook'
        : 'web_launch';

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
  };
}
