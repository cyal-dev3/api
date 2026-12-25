/** "other" is any other site. */
export type Platform = 'instagram' | 'tiktok' | 'youtube' | 'twitter' | 'other';

export type MediaType = 'video' | 'audio' | 'image';

export type Quality = 'best' | 'medium' | 'low';

/** How this API has to fetch a file that its clients cannot open by themselves. */
export interface RelayOptions {
  headers?: Record<string, string>;
  /** The audio, when the platform keeps it apart from the video. */
  audioUrl?: string;
  /** The host slows down those who ask for the whole file at once. */
  chunked?: boolean;
}

export interface MediaItem {
  url: string;
  type: MediaType;
  thumbnail?: string;
  /** Its presence means that clients get a link to this API instead of `url`. */
  relay?: RelayOptions;
}

export interface DownloadResult extends MediaItem {
  filename: string;
  size?: number;
  duration?: number;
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
