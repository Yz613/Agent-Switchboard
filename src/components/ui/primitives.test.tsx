import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CapacityBar } from './CapacityBar';
import { DisclosureButton } from './DisclosureButton';
import { SegmentedControl } from './SegmentedControl';

test('SegmentedControl renders a labeled group with aria-pressed states and counts', () => {
  const html = renderToStaticMarkup(
    <SegmentedControl
      ariaLabel="Filter tasks by status"
      variant="pills"
      value="running"
      onChange={() => {}}
      options={[
        { id: 'all', label: 'All', count: 5 },
        { id: 'running', label: 'Running', count: 2 },
        { id: 'failed', label: 'Failed', count: 0 },
      ]}
    />,
  );

  assert.match(html, /role="group"/);
  assert.match(html, /aria-label="Filter tasks by status"/);
  assert.match(html, /type="button"[^>]*aria-pressed="false"[^>]*><span>All<\/span><span[^>]*>5<\/span>/);
  assert.match(html, /type="button"[^>]*aria-pressed="true"[^>]*><span>Running<\/span><span[^>]*>2<\/span>/);
  assert.match(html, /type="button"[^>]*aria-pressed="false"[^>]*><span>Failed<\/span><span[^>]*>0<\/span>/);
});

test('CapacityBar renders progressbar semantics with clamped utilization and value text', () => {
  const normalHtml = renderToStaticMarkup(
    <CapacityBar label="Codex capacity" running={2} max={4} size="md" tone="slate" />,
  );

  assert.match(normalHtml, /role="progressbar"/);
  assert.match(normalHtml, /aria-label="Codex capacity"/);
  assert.match(normalHtml, /aria-valuemin="0"/);
  assert.match(normalHtml, /aria-valuemax="100"/);
  assert.match(normalHtml, /aria-valuenow="50"/);
  assert.match(normalHtml, /aria-valuetext="50% \(2 of 4 tasks running\)"/);
  assert.match(normalHtml, /aria-hidden="true"/);

  const overCapHtml = renderToStaticMarkup(
    <CapacityBar label="Muse capacity" running={6} max={4} size="sm" tone="blue" />,
  );

  assert.match(overCapHtml, /aria-valuenow="100"/);
  assert.match(overCapHtml, /aria-valuetext="100% \(6 of 4 tasks running\)"/);
  assert.match(overCapHtml, /bg-red-600/);

  const zeroMaxHtml = renderToStaticMarkup(
    <CapacityBar label="Idle agent capacity" running={0} max={0} />,
  );

  assert.match(zeroMaxHtml, /aria-valuenow="0"/);
  assert.match(zeroMaxHtml, /aria-valuetext="0% \(0 of 1 tasks running\)"/);
});

test('DisclosureButton renders native button with aria-expanded and aria-controls', () => {
  const collapsedHtml = renderToStaticMarkup(
    <DisclosureButton
      expanded={false}
      controlsId="task-details-42"
      onToggle={() => {}}
      aria-label="Task details"
    >
      <span>Toggle</span>
    </DisclosureButton>,
  );

  assert.match(collapsedHtml, /<button[^>]*type="button"/);
  assert.match(collapsedHtml, /aria-expanded="false"/);
  assert.match(collapsedHtml, /aria-controls="task-details-42"/);
  assert.match(collapsedHtml, /aria-label="Task details"/);

  const expandedHtml = renderToStaticMarkup(
    <DisclosureButton expanded={true} controlsId="task-details-42" onToggle={() => {}}>
      Task title
    </DisclosureButton>,
  );

  assert.match(expandedHtml, /aria-expanded="true"/);
  assert.match(expandedHtml, /aria-controls="task-details-42"/);
  assert.match(expandedHtml, />Task title<\/button>/);
});
