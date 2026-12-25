// Draws triangles, strokes, images and icons, in place of the pinned Vulkan renderer.
// vulkan_android.patch adds the calls. All functions run on the UI thread.
#pragma once

#include "vulkan_text_android.h"

typedef struct Shapes Shapes;

/// Everything one frame wants drawn, in dp, as the pinned renderer's `present` received it.
typedef struct ShapesFrame {
    const TriInst *triangles; uint32_t triangle_count;
    const StrokeInst *strokes; uint32_t stroke_count;
    const ImageInst *images; uint32_t image_count;
    const IconRun *icons; uint32_t icon_count;
    const uint8_t *text; uint64_t text_length; // Holds the icons' names.
    const ClipRect *clips; uint32_t clip_count;
    float scale;
} ShapesFrame;

/// Returns NULL if the GPU objects can't be created; the app then runs without shapes.
Shapes *shapes_create(const BloodVkTextVk *vk, PFN_vkCmdDraw draw, VkRenderPass render_pass);
/// `gpu_idle` is false when the device can't be waited on, and its objects must be left alone.
void shapes_destroy(Shapes *shapes, bool gpu_idle);
void shapes_set_render_pass(Shapes *shapes, VkRenderPass render_pass);

/// Call after waiting for the fence of frame `slot` and before recording into it.
void shapes_prepare(Shapes *shapes, uint32_t slot, const ShapesFrame *frame);
/// Outside a render pass: copies new pictures to the GPU.
void shapes_record_uploads(Shapes *shapes, VkCommandBuffer commands);
bool shapes_has_any(const Shapes *shapes);
/// Inside the render pass: draws the shapes of one draw-order bucket. Returns whether it drew, which
/// means the caller's pipeline and buffers are no longer bound.
bool shapes_draw(Shapes *shapes, VkCommandBuffer commands, uint32_t bucket, const BloodVkTextPush *push);
/// The recorded frame was submitted, so its uploads will happen.
void shapes_submitted(Shapes *shapes);

/// Also answers WindowHost.image, which `ui` code can call directly: see native_activity.patch.
/// Stores a picture (RGBA, straight alpha) under `image`, or under a new id if it is 0. Returns the id,
/// or 0 on failure. NULL pixels free it. Pictures outlive the renderer, which Android destroys whenever
/// the app leaves the screen.
uint32_t venule_set_image(uint32_t image, const uint8_t *rgba, size_t length, uint32_t width, uint32_t height);
void venule_free_images(void);
