"use client";

import { useEffect, useRef, useState } from "react";
import {
  Download,
  FileText,
  ImageOff,
  Mic,
  Sticker,
  LoaderCircle,
} from "lucide-react";
import {
  Attachment,
  AttachmentContent,
  AttachmentTitle,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentActions,
  AttachmentAction,
} from "@/components/ui/attachment";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { AmoAttachment } from "./amo-inbox-model";
import {
  safeAmoMediaUrl,
  amoDownloadUrl,
  amoFileSize,
} from "./amo-attachment-model";

function DownloadAction({
  file,
  label,
}: {
  file: AmoAttachment;
  label?: string;
}) {
  const url = amoDownloadUrl(file.url);
  const active = useRef<AbortController | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  useEffect(() => () => active.current?.abort(), []);
  const download = async () => {
    if (!url || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState("loading");
    try {
      const response = await fetch(url, {
        credentials: "same-origin",
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error("download");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const objectUrl = URL.createObjectURL(blob),
        anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = file.name;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      setState("idle");
    } catch {
      if (!controller.signal.aborted) setState("error");
    } finally {
      if (active.current === controller) active.current = null;
    }
  };
  return url ? (
    <AttachmentActions className="flex-col items-end">
      <AttachmentAction
        size={label ? "sm" : "icon-sm"}
        aria-label={`Скачать ${file.name}`}
        disabled={state === "loading"}
        onClick={download}
      >
        {state === "loading" ? (
          <LoaderCircle
            aria-hidden="true"
            className="animate-spin motion-reduce:animate-none"
          />
        ) : (
          <Download aria-hidden="true" />
        )}
        {label}
      </AttachmentAction>
      {state === "error" ? (
        <span role="status" className="text-xs text-destructive">
          Не удалось скачать
        </span>
      ) : null}
    </AttachmentActions>
  ) : null;
}
function Unavailable({
  file,
  reason,
}: {
  file: AmoAttachment;
  reason?: string;
}) {
  return (
    <Attachment state="error" className="w-80 max-w-full">
      <AttachmentMedia>
        <ImageOff aria-hidden="true" />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle title={file.name}>{file.name}</AttachmentTitle>
        <AttachmentDescription role="status">
          {reason ??
            (file.unavailable === "too_large"
              ? "Файл превышает 25 МБ"
              : "Вложение недоступно у источника")}
        </AttachmentDescription>
      </AttachmentContent>
      <DownloadAction file={file} />
    </Attachment>
  );
}
function Picture({ file, url }: { file: AmoAttachment; url: string }) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [open, setOpen] = useState(false);
  const sticker = file.kind === "sticker";
  return (
    <>
      <Attachment
        state={
          status === "error"
            ? "error"
            : status === "loading"
              ? "processing"
              : "done"
        }
        className="w-72 max-w-full flex-col items-stretch gap-0"
      >
        <div
          className={
            sticker ? "relative h-48 w-full" : "relative aspect-[4/3] w-full"
          }
        >
          {status === "loading" ? (
            <Skeleton className="absolute inset-0 size-full" />
          ) : null}
          {status === "error" ? (
            <div
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-3 text-center"
              role="status"
            >
              <ImageOff aria-hidden="true" />
              <span>
                Не удалось открыть {sticker ? "стикер" : "фотографию"}
              </span>
              <AttachmentAction size="sm" onClick={() => setStatus("loading")}>
                Повторить
              </AttachmentAction>
            </div>
          ) : (
            <button
              type="button"
              className="absolute inset-0 size-full rounded-xl outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
              aria-label={`Открыть ${sticker ? "стикер" : "фотографию"}: ${file.name}`}
              onClick={() => setOpen(true)}
              disabled={status !== "ready"}
            >
              {/* A private authenticated URL must bypass the public Next image optimizer. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={url}
                alt={file.name}
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                className={
                  sticker
                    ? "size-full object-contain p-3"
                    : "size-full rounded-t-xl object-cover"
                }
                style={{
                  visibility: status === "ready" ? "visible" : "hidden",
                }}
                onLoad={() => setStatus("ready")}
                onError={() => setStatus("error")}
              />
            </button>
          )}
        </div>
        <div className="flex min-w-0 items-center gap-2 px-2 pb-2 pt-1">
          <AttachmentContent>
            <AttachmentTitle title={file.name}>{file.name}</AttachmentTitle>
            {amoFileSize(file.size) ? (
              <AttachmentDescription>
                {amoFileSize(file.size)}
              </AttachmentDescription>
            ) : null}
          </AttachmentContent>
          <DownloadAction file={file} />
        </div>
      </Attachment>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="max-h-[90dvh] sm:max-w-3xl"
          aria-describedby={undefined}
        >
          <DialogHeader>
            <DialogTitle className="break-words pr-8">{file.name}</DialogTitle>
          </DialogHeader>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {open ? (
            <img
              src={url}
              alt={file.name}
              referrerPolicy="no-referrer"
              className="max-h-[65dvh] w-full object-contain"
              onError={() => {
                setOpen(false);
                setStatus("error");
              }}
            />
          ) : null}
          <DownloadAction file={file} label="Скачать" />
        </DialogContent>
      </Dialog>
    </>
  );
}
function Voice({ file, url }: { file: AmoAttachment; url: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <Attachment
      state={failed ? "error" : "done"}
      className="w-80 max-w-full flex-col items-stretch gap-0"
    >
      <div className="flex min-w-0 items-center gap-2 px-2 pt-2">
        <AttachmentMedia>
          <Mic aria-hidden="true" />
        </AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle>
            {file.kind === "voice" ? "Голосовое сообщение" : file.name}
          </AttachmentTitle>
          {amoFileSize(file.size) ? (
            <AttachmentDescription>
              {amoFileSize(file.size)}
            </AttachmentDescription>
          ) : null}
        </AttachmentContent>
        <DownloadAction file={file} />
      </div>
      <div className="h-16 px-2 py-2">
        {failed ? (
          <p role="status" className="text-sm">
            Не удалось воспроизвести. Скачайте аудиофайл.
          </p>
        ) : (
          <audio
            className="h-12 w-full"
            controls
            preload="none"
            aria-label={`Прослушать ${file.name}`}
            src={url}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </Attachment>
  );
}
function AnimatedSticker({ file, url }: { file: AmoAttachment; url: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <Attachment
      state={failed ? "error" : "done"}
      className="w-64 max-w-full flex-col items-stretch gap-0"
    >
      <div className="h-48 w-full">
        {failed ? (
          <div
            className="flex h-full items-center justify-center p-3 text-center"
            role="status"
          >
            Стикер доступен как файл
          </div>
        ) : (
          <video
            className="size-full object-contain"
            src={url}
            controls
            loop
            playsInline
            preload="none"
            aria-label={`Анимированный стикер: ${file.name}`}
            onError={() => setFailed(true)}
          />
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2 px-2 pb-2">
        <AttachmentContent>
          <AttachmentTitle>{file.name}</AttachmentTitle>
        </AttachmentContent>
        <DownloadAction file={file} />
      </div>
    </Attachment>
  );
}
export function AmoAttachmentView({ file }: { file: AmoAttachment }) {
  const url = safeAmoMediaUrl(file.url);
  if (!url || file.unavailable)
    return <Unavailable file={{ ...file, url: undefined }} />;
  if (file.kind === "sticker" && /\.webm$/i.test(file.name))
    return <AnimatedSticker key={url} file={file} url={url} />;
  if (
    file.kind === "image" ||
    (file.kind === "sticker" && !/\.(tgs|json|zip)$/i.test(file.name))
  )
    return <Picture key={url} file={file} url={url} />;
  if (file.kind === "voice" || file.kind === "audio")
    return <Voice key={url} file={file} url={url} />;
  const Icon = file.kind === "sticker" ? Sticker : FileText;
  return (
    <Attachment className="w-80 max-w-full">
      <AttachmentMedia>
        <Icon aria-hidden="true" />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle title={file.name}>{file.name}</AttachmentTitle>
        {file.kind === "sticker" ? (
          <AttachmentDescription>
            Стикер доступен как файл
          </AttachmentDescription>
        ) : amoFileSize(file.size) ? (
          <AttachmentDescription>
            {amoFileSize(file.size)}
          </AttachmentDescription>
        ) : null}
      </AttachmentContent>
      <DownloadAction file={file} />
    </Attachment>
  );
}
