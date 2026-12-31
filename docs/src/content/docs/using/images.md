---
title: Images
description: Provider-routed image generation, imports, exports, and platform surface profiles.
---

The Images plugin is Bakin's core image-generation layer. It routes requests to
the active runtime image adapter first, then falls back to configured direct
provider adapters when the runtime does not expose that route. Outputs are
always saved through [Assets](/docs/using/assets/) as **versioned assets** and
returned as a stable **`assetId`** for downstream workflows.

Generation and editing land on the versioned asset model: `generate` creates a
new asset (`v1`); `edit` (by `assetId`) appends a new version to an existing
asset (`v2`, `v3`, …) — so iterating on an image yields **one asset with a
version history**, not a pile of near-duplicates. `export` attaches a derived,
surface-sized deliverable to the asset (it is not a new version).

Use the recommendation tool before generation when the brief does not already
pin a provider, model, surface, and quality tier. Each version records its
provider/model/surface/route provenance in the manifest.

**Billed calls are idempotent.** If a client times out and retries an identical
`generate`/`edit` that already succeeded server-side, Bakin returns the
already-produced result instead of billing the provider twice (in-flight dedup
plus a short-TTL result cache keyed by the request signature). It is a dedup,
not a retry — failures still surface to the caller.

With the default OpenClaw runtime adapter, image generation uses
`openclaw infer image ...` under the hood. That means OpenClaw-owned auth,
including OpenAI Codex OAuth, stays inside OpenClaw. Bakin does not read
OpenClaw auth files or extract runtime tokens. Direct `OPENAI_API_KEY`,
`GEMINI_API_KEY`, and `GOOGLE_AI_API_KEY` environment variables remain
supported as fallback native routes.

## Core Flow

1. Build a prompt packet from the creative brief.
2. Call `bakin_exec_images_recommend` with the target surface and objective.
3. Get approval for the prompt packet, model route, platform surface, and usage
   constraints when the workflow requires it.
4. Call `bakin_exec_images_generate` (new asset) or `bakin_exec_images_edit`
   with an `assetId` (new version of an existing asset).
5. Pass the returned `assetId` to publishing or review tools. Use
   `bakin_exec_images_export` to attach a surface-sized deliverable.

## Providers

Runtime providers are discovered from `ctx.runtime.images.providers()` when the
active runtime supports image generation. OpenClaw currently exposes providers
such as OpenAI, Google, OpenRouter, LiteLLM, DeepInfra, fal, ComfyUI, MiniMax,
Vydra, and xAI when they are configured there.

The built-in direct fallback adapters cover:

- OpenAI: `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1`, `gpt-image-1-mini`
- Google Gemini: `gemini-3.1-flash-image-preview`, `gemini-3-pro-image-preview`

Use `provider/model` routes for runtime-specific providers, such as
`openrouter/google/gemini-3.1-flash-image-preview`. Use unqualified model ids
only for the built-in OpenAI and Google routes.

On Pi, a ChatGPT sign-in (`/login openai-codex`) makes images without an API key.
They use your ChatGPT plan, so they don't count toward a dollar limit. They are
always made with `gpt-image-2`, even when an agent asks for another OpenAI image
model. With an OpenAI key set, requests for `openai` use the key and are billed in
dollars.

## Tools

<!-- docs:exec-tools images -->
- `bakin_exec_images_edit`: Edit a managed image asset (by assetId) through the runtime image provider — edits the current version, appends a NEW VERSION to that same asset, and returns the assetId. Pass referenceImages to supply extra context images alongside the edited asset.
- `bakin_exec_images_export`: Export an existing image asset to a target surface profile by resizing, cropping, and format-converting it.
- `bakin_exec_images_generate`: Generate an image through a configured runtime image provider, save it as a NEW managed asset (v1), and return its assetId. Pass referenceImages to create a new image conditioned on existing assets/files (e.g. "in the style of these"); to revise an existing asset in place use bakin_exec_images_edit instead. In an interactive chat: omit taskId and, after it returns, deliver the image by embedding ![desc](/api/assets/<assetId>) in your reply — text alone delivers nothing.
- `bakin_exec_images_import`: Import an existing local image file as a new managed asset (v1) and return its assetId.
- `bakin_exec_images_profiles`: List image surface profiles and configured provider readiness. Use this before choosing dimensions or provider routes for image generation.
- `bakin_exec_images_recommend`: Recommend a deterministic image provider, model, surface profile, dimensions, and quality tier for an image generation request.
<!-- /docs:exec-tools -->

Full schemas and arguments are in the [Exec tools reference](/docs/reference/generated/exec-tools/).
