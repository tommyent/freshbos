import { useRef } from "react";
import type { ReactNode } from "react";
import { Upload } from "lucide-react";
import { BANNER_RATIO } from "../../../shared/document-style";

/** Twice the width of a letter page at 96 dpi: sharp on the page and in the PDF, a few 100 KB. */
const BANNER_WIDTH = 1632;

/** The middle of a w × h picture in the banner's shape, and the size to save it at. */
export function bannerCrop(w: number, h: number) {
  const width = Math.min(w, h * BANNER_RATIO);
  const height = width / BANNER_RATIO;
  const outWidth = Math.max(1, Math.round(Math.min(width, BANNER_WIDTH)));
  return {
    from: { x: (w - width) / 2, y: (h - height) / 2, width, height },
    to: { width: outWidth, height: Math.max(1, Math.round(outWidth / BANNER_RATIO)) },
  };
}

/** The chosen picture as a JPEG no larger than a document draws it, whatever the camera made. */
export async function bannerJpeg(file: File): Promise<File> {
  const picture = await createImageBitmap(file).catch(() => null);
  if (!picture) throw new Error("this file isn't a picture your browser can open");
  const { from, to } = bannerCrop(picture.width, picture.height);
  const canvas = document.createElement("canvas");
  canvas.width = to.width;
  canvas.height = to.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("the browser couldn't resize the picture");
  // JPEG has no transparency: what was see-through is white, as on paper.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, to.width, to.height);
  ctx.drawImage(picture, from.x, from.y, from.width, from.height, 0, 0, to.width, to.height);
  picture.close();
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.82));
  if (!blob) throw new Error("the browser couldn't resize the picture");
  return new File([blob], "banner.jpg", { type: "image/jpeg" });
}

/** Settings → Brand Appearance: a picture with its Upload, Replace and Remove buttons. */
export function BrandImageBox({
  title,
  name,
  url,
  hint,
  accept,
  uploading,
  onFile,
  onRemove,
  children,
}: {
  title: string;
  name: "Logo" | "Banner";
  url: string;
  hint: string;
  accept: string;
  uploading: boolean;
  onFile: (file: File) => void;
  onRemove: () => void;
  children?: ReactNode;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <div
      style={{
        background: "var(--surface-subtle)",
        border: "1px solid var(--border)",
        borderRadius: 8,
        padding: 16,
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text)", marginBottom: 10 }}>
        {title}
      </div>
      <div
        style={{
          background: "var(--surface)",
          border: "1px dashed var(--border-strong)",
          borderRadius: 8,
          padding: 16,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 12,
        }}
      >
        {url ? (
          <img
            src={url}
            alt={name === "Logo" ? "Company logo" : "Banner picture"}
            style={{
              maxHeight: 72,
              maxWidth: name === "Logo" ? 180 : "100%",
              objectFit: "contain",
            }}
          />
        ) : (
          <div
            style={{
              fontSize: 12.5,
              color: "var(--text-faint)",
              padding: "16px 0",
              textAlign: "center",
            }}
          >
            {hint}
          </div>
        )}
        <input
          ref={inputRef}
          type="file"
          accept={accept}
          aria-label={`${name} file`}
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) onFile(file);
          }}
        />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
          <button
            type="button"
            className="btn sm"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
          >
            <Upload size={13} />{" "}
            {uploading ? "Uploading…" : url ? `Replace ${name}` : `Upload ${name}`}
          </button>
          {url ? (
            <button type="button" className="btn sm" onClick={onRemove}>
              Remove {name.toLowerCase()}
            </button>
          ) : null}
        </div>
      </div>
      {children}
    </div>
  );
}
