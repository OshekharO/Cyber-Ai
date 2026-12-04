/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
  readonly VITE_REQUESTY_API_URL?: string;
  readonly VITE_REQUESTY_API_TOKEN?: string;
  readonly VITE_REQUESTY_MODEL?: string;
  readonly VITE_BRAVE_API_TOKEN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
