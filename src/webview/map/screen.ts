import CanvasKitInit, { type Canvas, type CanvasKit, type GrDirectContext, type MallocObj, type Surface } from "canvaskit-wasm";
import { Atlas } from "./atlas";

let loading: Promise<CanvasKit> | undefined;

/** The wasm file is a few megabytes, so one copy serves every map this page ever opens. */
export function loadCanvasKit(wasmUrl: string): Promise<CanvasKit> {
  loading ??= CanvasKitInit({ locateFile: () => wasmUrl }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/** Where frames go: the graphics card when there is one, ordinary memory when there is not. */
export interface Screen {
  /** Only with a graphics card. In memory it is quicker to draw images one by one. */
  readonly atlas: Atlas | null;
  /** Resizes the canvas if needed and returns what to draw on. */
  begin(width: number, height: number): Canvas;
  end(): void;
  dispose(): void;
}

/** Returns null when the page has no usable WebGL. The canvas can then still be given to `softwareScreen`. */
export function webglScreen(ck: CanvasKit, canvas: HTMLCanvasElement): Screen | null {
  // A browser that would only emulate WebGL is slower than CanvasKit drawing in memory by itself.
  // With antialias on, the graphics card draws the links' curves. Without it each one is drawn in memory and sent over.
  const handle = ck.GetWebGLContext(canvas, { failIfMajorPerformanceCaveat: 1, antialias: 1, alpha: 0 });
  if (!handle) return null;
  const context: GrDirectContext | null = ck.MakeWebGLContext(handle);
  if (!context) {
    ck.deleteContext(handle);
    throw new Error("WebGL started but could not be used.");
  }
  let surface: Surface | null = null;
  const atlas = new Atlas(ck, context);
  return {
    atlas,
    begin(width, height) {
      if (!surface || canvas.width !== width || canvas.height !== height) {
        surface?.delete();
        canvas.width = width;
        canvas.height = height;
        surface = ck.MakeOnScreenGLSurface(context, width, height, ck.ColorSpace.SRGB);
        if (!surface) throw new Error("WebGL could not make a drawing area.");
      }
      return surface.getCanvas();
    },
    end() {
      surface?.flush();
    },
    dispose() {
      surface?.delete();
      surface = null;
      atlas.dispose();
      context.releaseResourcesAndAbandonContext();
      context.delete();
      ck.deleteContext(handle);
    },
  };
}

/**
 * Draws in memory and copies the result onto a 2D canvas.
 * CanvasKit's own version keeps see-through pixels, which skips its fast drawing code. The map is always opaque.
 */
export function softwareScreen(ck: CanvasKit, canvas: HTMLCanvasElement): Screen {
  const target = canvas.getContext("2d", { alpha: false });
  if (!target) throw new Error("This window cannot draw the map.");
  let memory: { pixels: MallocObj; surface: Surface } | null = null;
  const free = () => {
    memory?.surface.delete();
    if (memory) ck.Free(memory.pixels);
    memory = null;
  };
  return {
    atlas: null,
    begin(width, height) {
      if (!memory || canvas.width !== width || canvas.height !== height) {
        free();
        canvas.width = width;
        canvas.height = height;
        const pixels = ck.Malloc(Uint8Array, width * height * 4);
        const surface = ck.MakeRasterDirectSurface({
          width, height, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Opaque, colorSpace: ck.ColorSpace.SRGB,
        }, pixels, width * 4);
        if (!surface) {
          ck.Free(pixels);
          throw new Error("There is not enough memory to draw the map.");
        }
        memory = { pixels, surface };
      }
      return memory.surface.getCanvas();
    },
    end() {
      if (!memory) return;
      memory.surface.flush();
      const { buffer, byteOffset, byteLength } = memory.pixels.toTypedArray();
      target.putImageData(new ImageData(new Uint8ClampedArray(buffer as ArrayBuffer, byteOffset, byteLength), canvas.width, canvas.height), 0, 0);
    },
    dispose: free,
  };
}
