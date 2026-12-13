import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const APP_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'App.tsx');

interface JsxTagNode {
  tag: string;
  attrs: Record<string, string | true>;
  rawOpening: string;
  innerText: string;
  children: JsxTagNode[];
}

function parseAttributes(rawAttrs: string): Record<string, string | true> {
  const attrs: Record<string, string | true> = {};
  let i = 0;
  const len = rawAttrs.length;

  while (i < len) {
    while (i < len && /\s/.test(rawAttrs[i])) i++;
    if (i >= len) break;

    // Skip JSX spread {...}
    if (rawAttrs[i] === '{') {
      let depth = 0;
      while (i < len) {
        if (rawAttrs[i] === '{') depth++;
        else if (rawAttrs[i] === '}') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      continue;
    }

    const nameStart = i;
    while (i < len && /[A-Za-z0-9_:-]/.test(rawAttrs[i])) i++;
    const name = rawAttrs.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }

    while (i < len && /\s/.test(rawAttrs[i])) i++;
    if (rawAttrs[i] !== '=') {
      attrs[name] = true;
      continue;
    }
    i++; // skip '='
    while (i < len && /\s/.test(rawAttrs[i])) i++;

    const quote = rawAttrs[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      while (i < len && rawAttrs[i] !== quote) {
        if (rawAttrs[i] === '\\') i++;
        i++;
      }
      attrs[name] = rawAttrs.slice(valStart, i);
      if (i < len) i++;
    } else if (rawAttrs[i] === '{') {
      const exprStart = i;
      let depth = 0;
      while (i < len) {
        const ch = rawAttrs[i];
        if (ch === '"' || ch === "'" || ch === '`') {
          i++;
          while (i < len && rawAttrs[i] !== ch) {
            if (rawAttrs[i] === '\\') i++;
            i++;
          }
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      attrs[name] = rawAttrs.slice(exprStart, i);
    }
  }

  return attrs;
}

function extractArticleTrees(source: string): JsxTagNode[] {
  const articles: JsxTagNode[] = [];
  const startRegex = /<article\b/g;
  let match: RegExpExecArray | null;

  while ((match = startRegex.exec(source)) !== null) {
    let i = match.index;
    const len = source.length;
    const stack: { node: JsxTagNode; contentStart: number }[] = [];

    while (i < len) {
      if (source[i] !== '<') {
        i++;
        continue;
      }

      // Closing tag
      if (source[i + 1] === '/') {
        const closeEnd = source.indexOf('>', i + 2);
        if (closeEnd === -1) break;
        const closeTag = source.slice(i + 2, closeEnd).trim();
        const top = stack.pop();
        if (top && top.node.tag === closeTag) {
          top.node.innerText = source.slice(top.contentStart, i);
          if (stack.length === 0) {
            articles.push(top.node);
            startRegex.lastIndex = closeEnd + 1;
            break;
          }
        }
        i = closeEnd + 1;
        continue;
      }

      // Opening or self-closing tag
      const tagMatch = /^<([A-Za-z][A-Za-z0-9._-]*)/.exec(source.slice(i));
      if (!tagMatch) {
        i++;
        continue;
      }
      const tag = tagMatch[1];
      let j = i + tagMatch[0].length;
      let braceDepth = 0;
      while (j < len) {
        const ch = source[j];
        if (ch === '"' || ch === "'" || ch === '`') {
          j++;
          while (j < len && source[j] !== ch) {
            if (source[j] === '\\') j++;
            j++;
          }
        } else if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
        } else if (ch === '>' && braceDepth === 0) {
          break;
        }
        j++;
      }

      const rawOpening = source.slice(i, j + 1);
      const isSelfClosing = rawOpening.endsWith('/>');
      const attrSlice = source.slice(
        i + tagMatch[0].length,
        isSelfClosing ? j - 1 : j,
      );
      const node: JsxTagNode = {
        tag,
        attrs: parseAttributes(attrSlice),
        rawOpening,
        innerText: '',
        children: [],
      };

      if (stack.length > 0) {
        stack[stack.length - 1].node.children.push(node);
      }

      if (!isSelfClosing) {
        stack.push({ node, contentStart: j + 1 });
      } else if (stack.length === 0) {
        articles.push(node);
        startRegex.lastIndex = j + 1;
        break;
      }

      i = j + 1;
    }
  }

  return articles;
}

function collectNodes(root: JsxTagNode, predicate: (node: JsxTagNode) => boolean): JsxTagNode[] {
  const results: JsxTagNode[] = [];
  const visit = (node: JsxTagNode) => {
    if (predicate(node)) results.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return results;
}

test('agent card <article> has no interactive button semantics and no nested interactive controls', () => {
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const articles = extractArticleTrees(source);
  assert.ok(articles.length > 0, 'Expected at least one <article> element in src/App.tsx');

  for (const article of articles) {
    assert.equal(article.attrs.role, undefined, '<article> must not have role="button"');
    assert.equal(article.attrs.tabIndex, undefined, '<article> must not have tabIndex');
    assert.equal(article.attrs.onClick, undefined, '<article> must not have onClick');
    assert.equal(article.attrs.onKeyDown, undefined, '<article> must not have onKeyDown');

    const articleClass = typeof article.attrs.className === 'string' ? article.attrs.className : '';
    assert.match(articleClass, /\brelative\b/, '<article> must have relative positioning');
    assert.match(
      articleClass,
      /\bfocus-within:ring-2\b/,
      '<article> must show a focus-within ring for keyboard focus visibility',
    );

    const checkNesting = (node: JsxTagNode, interactiveAncestors: string[]) => {
      const isInteractive =
        node.tag === 'button' ||
        node.tag === 'a' ||
        node.tag === 'ActionButton' ||
        node.tag === 'ActionLink' ||
        node.attrs.role === 'button';
      if (isInteractive) {
        assert.equal(
          interactiveAncestors.length,
          0,
          `Interactive element <${node.tag}> must not be nested inside ${interactiveAncestors.join(' > ')}`,
        );
      }
      const nextAncestors = isInteractive ? [...interactiveAncestors, node.tag] : interactiveAncestors;
      for (const child of node.children) {
        checkNesting(child, nextAncestors);
      }
    };
    checkNesting(article, []);
  }
});

test('agent card heading uses a stretched native button and sibling controls sit above the overlay', () => {
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const articles = extractArticleTrees(source);
  const card = articles[0];
  assert.ok(card, 'Expected agent card <article> in src/App.tsx');

  const headings = collectNodes(card, (node) => node.tag === 'h3');
  assert.equal(headings.length, 1, 'Expected one <h3> heading inside the agent card');

  const headingButtons = collectNodes(headings[0], (node) => node.tag === 'button');
  assert.equal(headingButtons.length, 1, 'Expected a native <button> inside the card <h3>');
  assert.equal(headingButtons[0].attrs.type, 'button', 'Heading button must have type="button"');
  const headingBtnClass =
    typeof headingButtons[0].attrs.className === 'string' ? headingButtons[0].attrs.className : '';
  assert.match(headingBtnClass, /\bafter:absolute\b/);
  assert.match(headingBtnClass, /\bafter:inset-0\b/);
  assert.match(headingBtnClass, /\btruncate\b/);

  // Task completion button sits above overlay without stopPropagation
  const taskButton = collectNodes(
    card,
    (node) => node.tag === 'button' && node.attrs.title === 'Mark task done',
  )[0];
  assert.ok(taskButton, 'Expected task completion <button> in agent card');
  const taskBtnClass =
    typeof taskButton.attrs.className === 'string' ? taskButton.attrs.className : '';
  assert.match(taskBtnClass, /\brelative\b/);
  assert.match(taskBtnClass, /\bz-10\b/);
  assert.match(taskBtnClass, /\bfocus-visible:outline-2\b/);
  assert.equal(
    taskButton.rawOpening.includes('stopPropagation'),
    false,
    'Task completion button should not call stopPropagation',
  );

  // External launch link sits above overlay without stopPropagation
  const links = collectNodes(card, (node) => node.tag === 'a' || node.tag === 'ActionLink');
  assert.equal(links.length, 1, 'Expected external Open link in agent card');
  const linkClass = typeof links[0].attrs.className === 'string' ? links[0].attrs.className : '';
  assert.match(linkClass, /\brelative\b/);
  assert.match(linkClass, /\bz-10\b/);
  if (links[0].tag === 'ActionLink') {
    const actionControlSource = fs.readFileSync(
      path.resolve(path.dirname(APP_PATH), 'components/ui/ActionControl.tsx'),
      'utf8',
    );
    assert.match(actionControlSource, /\bfocus-visible:outline-2\b/);
  } else {
    assert.match(linkClass, /\bfocus-visible:outline-2\b/);
  }
  assert.equal(
    links[0].rawOpening.includes('stopPropagation'),
    false,
    'External launch link should not call stopPropagation',
  );

  // Decorative "Inspect agent" span is hidden from assistive technology
  const inspectSpan = collectNodes(
    card,
    (node) =>
      node.tag === 'span' &&
      node.attrs['aria-hidden'] === 'true' &&
      node.innerText.includes('Inspect agent'),
  )[0];
  assert.ok(inspectSpan, 'Decorative "Inspect agent" span must have aria-hidden="true"');
});
