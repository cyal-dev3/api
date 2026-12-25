/** "other" is any other site. */
export type Platform = 'instagram' | 'tiktok' | 'youtube' | 'twitter' | 'other';

export type MediaType = 'video' | 'audio' | 'image';

export type Quality = 'best' | 'medium' | 'low';

export interface MediaItem {
  url: string;
  type: MediaType;
  thumbnail?: string;
}

export interface DownloadResult extends MediaItem {
  filename: string;
  size?: number;
  duration?: number;
  /** Headers the caller must send when fetching `url`; without them the host answers 403. */
  headers?: Record<string, string>;
  /** Every file of a carousel or slideshow. `url` is one of them. */
  items?: MediaItem[];
}

export interface DownloadRequest {
  url: string;
  quality: Quality;
  audioOnly: boolean;
}

export interface DownloadEngine {
  readonly name: string;
  /** The orchestrator only sends it links of these. */
  readonly supportedPlatforms: Platform[];
  /** Resolves with a usable result or rejects with a DownloaderError. */
  download(request: DownloadRequest, signal?: AbortSignal): Promise<DownloadResult>;
  isAvailable(): Promise<boolean>;
}

export interface EngineStatus {
  name: string;
  available: boolean;
  platforms: Platform[];
}
