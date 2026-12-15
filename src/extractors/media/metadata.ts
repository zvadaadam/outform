import type { MediaPlatform } from "../../utils/url";
import type { OutformIssue } from "../../errors";

export type Info = Record<string, unknown>;
export interface MediaAsset {
  id: string;
  index: number;
  kind: "video" | "image" | "audio";
  /** This file contains only the publicly offered preview of the track. */
  preview?: true;
  url: string | null;
  thumbnail: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  file: string | null;
  artifact?: MediaFileInfo;
  sourceMedia?: {
    kind: "video" | "audio";
    url: string | null;
    width: number | null;
    height: number | null;
    duration: number | null;
  };
}
export interface MediaFileInfo {
  bytes: number;
  sha256: string;
  contentType: string;
  width: number | null;
  height: number | null;
  duration: number | null;
  hasAudio: boolean | null;
  verification: "transport" | "signature" | "probe" | "decode";
  inputSha256?: string;
}
export interface MediaSaveOptions {
  format?: "mp4" | "mp3" | "original";
  /** Save a Spotify track's public preview. Defaults to its original format. */
  preview?: boolean;
  /** Preferred maximum on the shorter side. If all renditions are larger, select the smallest. MP4 defaults to 1080. */
  resolution?: number;
  signal?: AbortSignal;
  maxBytes?: number;
  maxDuration?: number;
  maxItems?: number;
  timeoutMs?: number;
  verification?: "probe" | "decode";
  /**
   * Keep yt-dlp to the sites it has an extractor for, so a post cannot send it to an arbitrary address. For a caller
   * that passes on links it did not choose, such as an agent.
   */
  publicOnly?: boolean;
}
export interface MediaResult {
  platform: MediaPlatform | "local";
  id: string;
  title: string;
  description: string;
  author: string | null;
  thumbnail: string | null;
  source: string;
  /** External page credited by an Are.na block. Outform does not follow this link. */
  linkedUrl?: string;
  /** One entry per public Are.na channel item, including text, links and nested channels. */
  channelItems?: ChannelItem[];
  uploadDate: string | null;
  media: MediaAsset[];
  directory: string | null;
  issues: OutformIssue[];
}

export interface ChannelItem
  extends Pick<MediaResult, "id" | "title" | "description" | "author" | "uploadDate" | "source" | "linkedUrl"> {
  index: number;
  type: string;
  /** The matching media[].index. Duplicates share the first file. Metadata-only items have no media index. */
  mediaIndex: number | null;
}

export function record(value: unknown): value is Info {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function records(value: unknown): Info[] {
  return Array.isArray(value) ? value.filter(record) : [];
}
export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
export function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
export function httpUrl(value: unknown): string | null {
  try {
    const url = new URL(text(value));
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export interface MediaCandidate {
  url: string;
  width?: number | null;
  height?: number | null;
}

export type MediaTransfer =
  | { type: "http"; candidates: MediaCandidate[] }
  | { type: "yt-dlp"; info: Info }
  | { type: "file"; path: string };
export interface ResolvedMedia {
  result: MediaResult;
  transfers: Map<number, MediaTransfer>;
}
