import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { IconButton } from './ui/IconButton';

export interface ToastRegionProps {
  message: string | null;
  messageId?: number;
  onDismiss: () => void;
}

export function ToastRegion({ message, messageId = 0, onDismiss }: ToastRegionProps) {
  const [visible, setVisible] = useState<{ message: string; id: number } | null>(() =>
    message ? { message, id: messageId } : null,
  );
  const prevRef = useRef<{ message: string; id: number } | null>(
    message ? { message, id: messageId } : null,
  );

  useEffect(() => {
    if (!message) {
      prevRef.current = null;
      setVisible(null);
      return;
    }

    const prev = prevRef.current;
    prevRef.current = { message, id: messageId };

    if (prev && prev.message === message && prev.id !== messageId) {
      setVisible(null);
      const frameId = window.requestAnimationFrame(() => {
        setVisible({ message, id: messageId });
      });
      return () => window.cancelAnimationFrame(frameId);
    }

    setVisible({ message, id: messageId });
  }, [message, messageId]);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="fixed bottom-5 right-5 z-50 pointer-events-none"
    >
      {visible && (
        <div
          key={visible.id}
          className="pointer-events-auto max-w-sm bg-slate-900 text-white text-xs font-medium px-4 py-3 rounded-xl shadow-lg flex items-center gap-3"
        >
          <span>{visible.message}</span>
          <IconButton
            onClick={onDismiss}
            aria-label="Close notification"
            className="p-1.5 text-slate-400 hover:text-white shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </IconButton>
        </div>
      )}
    </div>
  );
}
