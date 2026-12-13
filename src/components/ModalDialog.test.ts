import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FocusTarget,
  handleDialogCancelEvent,
  resolveInitialFocusTarget,
  resolveRestoreFocusTarget,
  shouldDismissOnBackdropClick,
} from './ModalDialog';

function createFocusTarget(isConnected = true): FocusTarget & { focused: boolean } {
  const target = {
    isConnected,
    focused: false,
    focus() {
      target.focused = true;
    },
  };
  return target;
}

test('resolveInitialFocusTarget prefers a connected initialFocusRef element over the dialog container', () => {
  const nameInput = createFocusTarget(true);
  const dialog = createFocusTarget(true);

  const target = resolveInitialFocusTarget(nameInput, dialog);
  assert.equal(target, nameInput);
});

test('resolveInitialFocusTarget falls back to the dialog container when initialFocusRef is absent or disconnected', () => {
  const disconnectedInput = createFocusTarget(false);
  const dialog = createFocusTarget(true);

  assert.equal(resolveInitialFocusTarget(null, dialog), dialog);
  assert.equal(resolveInitialFocusTarget(undefined, dialog), dialog);
  assert.equal(resolveInitialFocusTarget(disconnectedInput, dialog), dialog);
  assert.equal(resolveInitialFocusTarget(null, null), null);
});

test('resolveRestoreFocusTarget returns the triggering element when it is still connected', () => {
  const triggerButton = createFocusTarget(true);
  const mainLandmark = createFocusTarget(true);

  const target = resolveRestoreFocusTarget(triggerButton, mainLandmark);
  assert.equal(target, triggerButton);
});

test('resolveRestoreFocusTarget falls back to fallbackFocusRef when the trigger was unmounted', () => {
  const deletedEditButton = createFocusTarget(false);
  const mainLandmark = createFocusTarget(true);

  const target = resolveRestoreFocusTarget(deletedEditButton, mainLandmark);
  assert.equal(target, mainLandmark);
});

test('resolveRestoreFocusTarget returns null when neither trigger nor fallback is connected', () => {
  const deletedEditButton = createFocusTarget(false);
  const detachedFallback = createFocusTarget(false);

  assert.equal(resolveRestoreFocusTarget(deletedEditButton, detachedFallback), null);
  assert.equal(resolveRestoreFocusTarget(null, null), null);
});

test('handleDialogCancelEvent prevents native dismissal and calls onClose when dismissal is enabled', () => {
  let prevented = false;
  let closed = false;

  const didClose = handleDialogCancelEvent(
    {
      preventDefault() {
        prevented = true;
      },
    },
    false,
    () => {
      closed = true;
    },
  );

  assert.equal(prevented, true);
  assert.equal(closed, true);
  assert.equal(didClose, true);
});

test('handleDialogCancelEvent blocks Escape dismissal when disableDismiss is true', () => {
  let prevented = false;
  let closed = false;

  const didClose = handleDialogCancelEvent(
    {
      preventDefault() {
        prevented = true;
      },
    },
    true,
    () => {
      closed = true;
    },
  );

  assert.equal(prevented, true);
  assert.equal(closed, false);
  assert.equal(didClose, false);
});

test('shouldDismissOnBackdropClick only dismisses when clicking the dialog backdrop and dismissal is enabled', () => {
  const dialogEl = { tagName: 'DIALOG' };
  const innerCardEl = { tagName: 'DIV' };

  assert.equal(shouldDismissOnBackdropClick(dialogEl, dialogEl, false), true);
  assert.equal(shouldDismissOnBackdropClick(innerCardEl, dialogEl, false), false);
  assert.equal(shouldDismissOnBackdropClick(dialogEl, dialogEl, true), false);
  assert.equal(shouldDismissOnBackdropClick(null, null, false), false);
});
