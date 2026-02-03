export type Platform = 'instagram' | 'tiktok' | 'youtube' | 'twitter' | 'unknown';

export type MediaType = 'video' | 'audio' | 'image';

export interface DownloadResult {
  url: string;
  type: MediaType;
  filename: string;
  buffer?: Buffer;
  size?: number;
  duration?: number;
  thumbnail?: string;
}

export interface DownloadRequest {
  url: string;
  quality?: 'best' | 'medium' | 'low';
  audioOnly?: boolean;
}

export interface EngineResponse {
  success: boolean;
  data?: DownloadResult;
  error?: string;
  retryable: boolean;
}

export interface DownloadEngine {
  name: string;
  supportedPlatforms: Platform[];
  download(request: DownloadRequest): Promise<EngineResponse>;
  isAvailable(): Promise<boolean>;
}

export interface CobaltApiResponse {
  status: 'tunnel' | 'redirect' | 'picker' | 'error';
  url?: string;
  urls?: Array<{ url: string; type: string }>;
  filename?: string;
  error?: string;
}

export interface YtDlpJsonOutput {
  id: string;
  title: string;
  url?: string;
  urls?: string;
  ext: string;
  duration?: number;
  thumbnail?: string;
  filesize?: number;
  filename?: string;
  _type?: string;
  entries?: YtDlpJsonOutput[];
}

export interface OrchestratorResult {
  success: boolean;
  data?: DownloadResult;
  engine: string;
  attempts: EngineAttempt[];
}

export interface EngineAttempt {
  engine: string;
  success: boolean;
  error?: string;
  durationMs: number;
}
