import React, { useEffect, useRef } from 'react';

export interface FocusTarget {
  isConnected?: boolean;
  focus: () => void;
}

export interface CancelableEventLike {
  preventDefault: () => void;
}

export function resolveInitialFocusTarget(
  initialFocusEl: FocusTarget | null | undefined,
  dialogEl: FocusTarget | null | undefined,
): FocusTarget | null {
  if (initialFocusEl && initialFocusEl.isConnected !== false) {
    return initialFocusEl;
  }
  if (dialogEl && dialogEl.isConnected !== false) {
    return dialogEl;
  }
  return null;
}

export function resolveRestoreFocusTarget(
  previousFocusEl: FocusTarget | null | undefined,
  fallbackFocusEl: FocusTarget | null | undefined,
): FocusTarget | null {
  if (previousFocusEl && previousFocusEl.isConnected) {
    return previousFocusEl;
  }
  if (fallbackFocusEl && fallbackFocusEl.isConnected) {
    return fallbackFocusEl;
  }
  return null;
}

export function shouldDismissOnBackdropClick(
  target: unknown,
  dialogEl: unknown,
  disableDismiss: boolean,
): boolean {
  return !disableDismiss && dialogEl != null && target === dialogEl;
}

export function handleDialogCancelEvent(
  event: CancelableEventLike,
  disableDismiss: boolean,
  onClose: () => void,
): boolean {
  event.preventDefault();
  if (disableDismiss) {
    return false;
  }
  onClose();
  return true;
}

export interface ModalDialogProps {
  isOpen: boolean;
  onClose: () => void;
  labelledBy: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  disableDismiss?: boolean;
  panelClassName?: string;
  children: React.ReactNode;
}

export function ModalDialog({
  isOpen,
  onClose,
  labelledBy,
  initialFocusRef,
  fallbackFocusRef,
  disableDismiss = false,
  panelClassName = 'bg-white border border-slate-200 rounded-2xl w-full overflow-hidden shadow-lg',
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const disableDismissRef = useRef(disableDismiss);
  const mouseDownInsidePanelRef = useRef(false);

  onCloseRef.current = onClose;
  disableDismissRef.current = disableDismiss;

  useEffect(() => {
    if (!isOpen) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const active = document.activeElement;
    previousFocusRef.current = active instanceof HTMLElement ? active : null;

    if (!dialog.open && typeof dialog.showModal === 'function') {
      dialog.showModal();
    }

    const initialTarget = resolveInitialFocusTarget(initialFocusRef?.current, dialog);
    initialTarget?.focus();

    const onCancel = (event: Event) => {
      handleDialogCancelEvent(event, disableDismissRef.current, () => onCloseRef.current());
    };

    dialog.addEventListener('cancel', onCancel);

    return () => {
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open && typeof dialog.close === 'function') {
        dialog.close();
      }
      const restoreTarget = resolveRestoreFocusTarget(
        previousFocusRef.current,
        fallbackFocusRef?.current,
      );
      restoreTarget?.focus();
    };
  }, [isOpen, initialFocusRef, fallbackFocusRef]);

  if (!isOpen) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={labelledBy}
      tabIndex={-1}
      onMouseDown={(event) => {
        mouseDownInsidePanelRef.current = event.target !== dialogRef.current;
      }}
      onClick={(event) => {
        const startedInside = mouseDownInsidePanelRef.current;
        mouseDownInsidePanelRef.current = false;
        if (
          !startedInside &&
          shouldDismissOnBackdropClick(event.target, dialogRef.current, disableDismiss)
        ) {
          onClose();
        }
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-xl max-h-[calc(100dvh-2rem)] overflow-visible bg-transparent p-0 border-0 backdrop:bg-slate-950/40 focus:outline-none"
    >
      <div className={panelClassName}>{children}</div>
    </dialog>
  );
}
