import Link from "next/link";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  instructions,
  instructionHref,
  resolveInstruction,
  type InstructionImageKey,
  type InstructionVideoKey,
} from "./catalog";
import publishedScreenshots from "./screenshots.json";

export type InstructionScreenshot = {
  src: `/instructions/${string}.png`;
  alt: string;
  width: number;
  height: number;
};
export type InstructionScreenshots = Partial<
  Record<InstructionImageKey, InstructionScreenshot>
>;

export type InstructionVideo = {
  src: `/instructions/${string}.mp4`;
  poster: `/instructions/${string}.png`;
  title: string;
};
export type InstructionVideos = Partial<
  Record<InstructionVideoKey, InstructionVideo>
>;

export const instructionVideos: InstructionVideos = {
  newVisitVideo: {
    src: "/instructions/new-visit.mp4",
    poster: "/instructions/02-new-visit.png",
    title: "Заполнение записи и расчёт окончания",
  },
  paymentVideo: {
    src: "/instructions/payment.mp4",
    poster: "/instructions/08-cash-payment.png",
    title: "Выбор счёта и суммы оплаты",
  },
  scheduleVideo: {
    src: "/instructions/schedule.mp4",
    poster: "/instructions/11-employee-schedule.png",
    title: "Рабочий день с перерывом",
  },
};

function GuideVideo({ video }: { video?: InstructionVideo }) {
  if (!video) return null;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={video.title}>
      <h3 className="font-semibold">{video.title}</h3>
      <video
        controls
        playsInline
        preload="none"
        poster={video.poster}
        aria-label={video.title}
        className="h-auto w-full rounded-lg border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <source src={video.src} type="video/mp4" />
        <a href={video.src}>Открыть видео</a>
      </video>
    </section>
  );
}

function StepImage({ screenshot }: { screenshot?: InstructionScreenshot }) {
  if (!screenshot) return null;
  return (
    <figure className="mt-4 min-w-0 overflow-hidden rounded-lg border">
      <img
        src={screenshot.src}
        alt={screenshot.alt}
        width={screenshot.width}
        height={screenshot.height}
        loading="lazy"
        decoding="async"
        className="h-auto w-full"
      />
    </figure>
  );
}

export function InstructionsPage({
  guide,
  screenshots = publishedScreenshots as InstructionScreenshots,
  videos = instructionVideos,
}: {
  guide?: string | string[];
  screenshots?: InstructionScreenshots;
  videos?: InstructionVideos;
}) {
  const current = resolveInstruction(guide);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageHeader title="Инструкции" />
      <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <article
          key={current.id}
          aria-labelledby="instruction-title"
          className="min-w-0"
        >
          <Card>
            <CardHeader>
              <CardTitle>
                <h2
                  id="instruction-title"
                  className="scroll-mt-6 text-xl font-semibold text-balance"
                >
                  {current.title}
                </h2>
              </CardTitle>
            </CardHeader>
            <CardContent className="flex min-w-0 flex-col gap-6">
              {current.status === "available" ? (
                <>
                  <ol className="flex list-decimal flex-col gap-5 pl-6 marker:font-semibold marker:text-primary">
                    {current.steps.map((step, index) => (
                      <li
                        key={index}
                        className="min-w-0 pl-1 leading-relaxed wrap-anywhere"
                      >
                        {step.text}
                        <StepImage
                          screenshot={
                            step.image ? screenshots[step.image] : undefined
                          }
                        />
                      </li>
                    ))}
                  </ol>
                  {current.caution ? (
                    <Alert>
                      <AlertDescription>{current.caution}</AlertDescription>
                    </Alert>
                  ) : null}
                  <GuideVideo
                    video={current.video ? videos[current.video] : undefined}
                  />
                </>
              ) : (
                <p className="leading-relaxed">{current.notice}</p>
              )}
              {current.destination ? (
                <div>
                  <Button variant="outline" asChild>
                    <Link href={current.destination.href}>
                      {current.destination.label}
                    </Link>
                  </Button>
                </div>
              ) : null}
            </CardContent>
          </Card>
        </article>
        <aside className="order-first min-w-0 lg:order-last lg:sticky lg:top-6">
          <nav
            aria-label="Темы инструкций"
            className="flex flex-col gap-5 rounded-xl border bg-card p-4"
          >
            {Array.from(
              new Set(instructions.map((instruction) => instruction.section)),
            ).map((section) => (
              <div key={section} className="flex flex-col gap-2">
                <h2 className="text-sm font-semibold">{section}</h2>
                <ul className="flex flex-col gap-1">
                  {instructions
                    .filter((instruction) => instruction.section === section)
                    .map((instruction) => (
                      <li key={instruction.id}>
                        <Link
                          href={instructionHref(instruction.id)}
                          aria-current={
                            instruction.id === current.id ? "page" : undefined
                          }
                          className={cn(
                            "block rounded-lg px-3 py-2 text-sm leading-snug wrap-anywhere transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                            instruction.id === current.id &&
                              "bg-secondary text-secondary-foreground font-medium",
                          )}
                        >
                          {instruction.title}
                        </Link>
                      </li>
                    ))}
                </ul>
              </div>
            ))}
          </nav>
        </aside>
      </div>
    </div>
  );
}
