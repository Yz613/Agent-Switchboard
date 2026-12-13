import fs from 'fs';
import path from 'path';

export interface PersistableRun {
  startedAt: string;
}

export interface RunPersisterFs {
  writeFile: (filePath: string, data: string, encoding: 'utf8') => Promise<void>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  unlink: (filePath: string) => Promise<void>;
}

export interface RunPersisterOptions<T extends PersistableRun> {
  filePath: string;
  getRuns: () => Iterable<T>;
  debounceMs?: number;
  maxRuns?: number;
  fsPromises?: RunPersisterFs;
  warn?: (message: string, err: unknown) => void;
}

export interface RunPersister {
  schedule(): void;
  flush(): Promise<void>;
  dispose(): void;
}

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_RUNS = 200;

export function createRunPersister<T extends PersistableRun>(
  options: RunPersisterOptions<T>,
): RunPersister {
  const {
    filePath,
    getRuns,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    maxRuns = DEFAULT_MAX_RUNS,
    fsPromises = fs.promises,
    warn = (message, err) => console.warn(message, err),
  } = options;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let inFlight: Promise<void> | null = null;
  let disposed = false;
  let tempCounter = 0;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const writeOnce = async (): Promise<void> => {
    const tempPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.${process.pid}.${++tempCounter}.tmp`,
    );

    try {
      const items = Array.from(getRuns())
        .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
        .slice(0, maxRuns);
      const payload = JSON.stringify(items);

      await fsPromises.writeFile(tempPath, payload, 'utf8');
      await fsPromises.rename(tempPath, filePath);
    } catch (err) {
      try {
        await fsPromises.unlink(tempPath);
      } catch {
        // Ignore cleanup errors if the temporary file was never created or already removed
      }
      warn('Could not persist runs:', err);
    }
  };

  const startDrain = (): Promise<void> => {
    if (inFlight !== null) {
      return inFlight;
    }

    inFlight = (async () => {
      try {
        while (dirty) {
          dirty = false;
          await writeOnce();
        }
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  };

  const schedule = () => {
    if (disposed) return;
    dirty = true;
    if (inFlight !== null || timer !== null) {
      return;
    }

    timer = setTimeout(() => {
      timer = null;
      if (!disposed && dirty) {
        void startDrain();
      }
    }, debounceMs);
  };

  const flush = async (): Promise<void> => {
    clearTimer();
    if (inFlight !== null) {
      await inFlight;
    }
    if (!disposed && dirty) {
      await startDrain();
    }
  };

  const dispose = () => {
    disposed = true;
    dirty = false;
    clearTimer();
  };

  return { schedule, flush, dispose };
}
