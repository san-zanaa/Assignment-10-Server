import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';

// Resolve the backend's own ignored environment file regardless of the caller's
// working directory. Explicit deployment environment variables take priority.
config({ path: fileURLToPath(new URL('.env', import.meta.url)), quiet: true });
