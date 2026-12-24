#include "shapes.h"

#include <android/log.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "../../ui_clips.h"
#include "phone.h"
#include "shapes_spv.h"
#include "symbols.h"

#define SLOTS BLOOD_VK_TEXT_FRAMES
#define BUCKETS BLOOD_VK_TEXT_BUCKETS // 256 draw bands, then 256 more for overlays.
#define MAX_PICTURES 4096u
#define MAX_ICON_PIXELS 512u
#define SHAPES_LOG(...) __android_log_print(ANDROID_LOG_WARN, "BloodAndroid", __VA_ARGS__)

enum { TRIANGLE, STROKE, PICTURE, MASK }; // As in shapes.frag.

typedef struct Shape {
    float box[4], p[4], q[4], c0[4], c1[4], c2[4], clip[4], clip_radii[4];
    uint32_t meta[4];
} Shape;

// ---- Pictures the app uploaded ------------------------------------------------------------------

typedef struct Picture {
    uint8_t *rgba;
    uint32_t width, height;
    uint32_t version; // Changes with the pixels, so a renderer knows to upload again.
} Picture;

static Picture g_pictures[MAX_PICTURES]; // Index is the id minus one.
static uint32_t g_version;

uint32_t venule_set_image(uint32_t image, const uint8_t *rgba, size_t length, uint32_t width, uint32_t height) {
    if (image > MAX_PICTURES) return 0u;
    if (rgba == NULL) {
        if (image != 0u) {
            free(g_pictures[image - 1u].rgba);
            g_pictures[image - 1u] = (Picture){ 0 };
        }
        return 0u;
    }
    if (width == 0u || height == 0u || width > 16384u || height > 16384u || (size_t)width > SIZE_MAX / 4u / (size_t)height) return 0u;
    size_t size = (size_t)width * height * 4u;
    if (length < size) return 0u;
    for (uint32_t i = 0u; image == 0u && i < MAX_PICTURES; i += 1u) {
        if (g_pictures[i].rgba == NULL) image = i + 1u;
    }
    uint8_t *copy = image != 0u ? malloc(size) : NULL;
    if (copy == NULL) return 0u;
    memcpy(copy, rgba, size);
    free(g_pictures[image - 1u].rgba);
    g_pictures[image - 1u] = (Picture){ .rgba = copy, .width = width, .height = height, .version = ++g_version };
    return image;
}

void venule_free_images(void) {
    for (uint32_t image = 1u; image <= MAX_PICTURES; image += 1u) (void)venule_set_image(image, NULL, 0u, 0u, 0u);
}

/// Answers WindowHost.image, which `ui` code can call directly.
__attribute__((visibility("default")))
uint64_t blood_ui_image(uint64_t host, uint64_t image, const uint8_t *rgba, uint64_t length, uint64_t width, uint64_t height) {
    (void)host;
    if (image > MAX_PICTURES || width > UINT32_MAX || height > UINT32_MAX) return 0u;
    return venule_set_image((uint32_t)image, length > 0u ? rgba : NULL, (size_t)length, (uint32_t)width, (uint32_t)height);
}

// ---- GPU objects --------------------------------------------------------------------------------

/// A picture or icon on the GPU. Each has its own descriptor pool, so freeing one frees everything.
typedef struct Texture {
    char *icon;       // Cache key for an icon; NULL for an app's picture.
    uint32_t image;   // The app's id, for a picture.
    uint32_t version;
    uint32_t width, height;
    VkImage handle;
    VkDeviceMemory memory;
    VkImageView view;
    VkDescriptorPool pool;
    VkDescriptorSet set;
    VkBuffer staging;
    VkDeviceMemory staging_memory;
    bool uploaded, recorded;
    uint64_t last_used;
    struct Texture *next;
} Texture;

/// Objects no longer needed, kept until every frame that might use them has finished.
typedef struct Retired {
    Texture *texture; // Whole texture, or NULL for just a buffer.
    VkBuffer buffer;
    VkDeviceMemory memory;
    uint32_t waiting; // One bit per frame slot.
    struct Retired *next;
} Retired;

typedef struct Draw { uint32_t first, count; Texture *texture; } Draw;

struct Shapes {
    BloodVkTextVk vk;
    PFN_vkCmdDraw draw;
    VkSampler sampler;
    VkDescriptorSetLayout set_layout;
    VkPipelineLayout layout;
    VkPipeline pipeline;
    Texture *textures;
    Texture *blank; // Bound for shapes that have no picture.
    Retired *retired;
    uint64_t frame_number;
    uint32_t slot;
    struct { VkBuffer buffer; VkDeviceMemory memory; void *mapped; uint32_t capacity; } vertices[SLOTS];
    Shape *list, *sorted;
    Texture **list_textures;
    uint32_t *list_buckets;
    uint32_t count, capacity;
    Draw *draws;
    uint32_t draw_count, bucket_start[BUCKETS + 1u];
};

static bool find_memory(const BloodVkTextVk *vk, uint32_t types, VkMemoryPropertyFlags wanted, uint32_t *index) {
    for (uint32_t i = 0u; i < vk->mem_props.memoryTypeCount; i += 1u) {
        if ((types & 1u << i) != 0u && (vk->mem_props.memoryTypes[i].propertyFlags & wanted) == wanted) {
            *index = i;
            return true;
        }
    }
    return false;
}

static void free_buffer(const BloodVkTextVk *vk, VkBuffer buffer, VkDeviceMemory memory) {
    if (buffer != VK_NULL_HANDLE) vk->DestroyBuffer(vk->device, buffer, NULL);
    if (memory != VK_NULL_HANDLE) vk->FreeMemory(vk->device, memory, NULL); // Also unmaps it.
}

/// Creates a buffer the CPU can write, left mapped at `*mapped`.
static bool create_buffer(const BloodVkTextVk *vk, VkDeviceSize size, VkBufferUsageFlags usage,
    VkBuffer *buffer, VkDeviceMemory *memory, void **mapped) {
    *buffer = VK_NULL_HANDLE;
    *memory = VK_NULL_HANDLE;
    const VkBufferCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = size, .usage = usage, .sharingMode = VK_SHARING_MODE_EXCLUSIVE };
    if (vk->CreateBuffer(vk->device, &info, NULL, buffer) != VK_SUCCESS) { *buffer = VK_NULL_HANDLE; return false; }
    VkMemoryRequirements needs;
    vk->GetBufferMemoryRequirements(vk->device, *buffer, &needs);
    VkMemoryAllocateInfo allocation = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = needs.size };
    if (find_memory(vk, needs.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT,
            &allocation.memoryTypeIndex) &&
        vk->AllocateMemory(vk->device, &allocation, NULL, memory) == VK_SUCCESS) {
        if (vk->BindBufferMemory(vk->device, *buffer, *memory, 0u) == VK_SUCCESS &&
            vk->MapMemory(vk->device, *memory, 0u, VK_WHOLE_SIZE, 0u, mapped) == VK_SUCCESS) return true;
    } else {
        *memory = VK_NULL_HANDLE;
    }
    free_buffer(vk, *buffer, *memory);
    *buffer = VK_NULL_HANDLE;
    *memory = VK_NULL_HANDLE;
    return false;
}

static void free_texture(const BloodVkTextVk *vk, Texture *t, bool gpu_idle) {
    if (gpu_idle) {
        free_buffer(vk, t->staging, t->staging_memory);
        if (t->pool != VK_NULL_HANDLE) vk->DestroyDescriptorPool(vk->device, t->pool, NULL);
        if (t->view != VK_NULL_HANDLE) vk->DestroyImageView(vk->device, t->view, NULL);
        if (t->handle != VK_NULL_HANDLE) vk->DestroyImage(vk->device, t->handle, NULL);
        if (t->memory != VK_NULL_HANDLE) vk->FreeMemory(vk->device, t->memory, NULL);
    }
    free(t->icon);
    free(t);
}

static Texture *create_texture(Shapes *s, const uint8_t *rgba, uint32_t width, uint32_t height) {
    const BloodVkTextVk *vk = &s->vk;
    Texture *t = calloc(1u, sizeof(*t));
    if (t == NULL) return NULL;
    t->width = width;
    t->height = height;
    const VkDeviceSize size = (VkDeviceSize)width * height * 4u;
    void *mapped = NULL;
    const VkImageCreateInfo image = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D, .format = VK_FORMAT_R8G8B8A8_SRGB,
        .extent = { width, height, 1u }, .mipLevels = 1u, .arrayLayers = 1u, .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL, .usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT };
    if (!create_buffer(vk, size, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &t->staging, &t->staging_memory, &mapped)) goto fail;
    memcpy(mapped, rgba, (size_t)size);
    if (vk->CreateImage(vk->device, &image, NULL, &t->handle) != VK_SUCCESS) { t->handle = VK_NULL_HANDLE; goto fail; }
    VkMemoryRequirements needs;
    vk->GetImageMemoryRequirements(vk->device, t->handle, &needs);
    VkMemoryAllocateInfo allocation = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = needs.size };
    if (!find_memory(vk, needs.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT, &allocation.memoryTypeIndex) &&
        !find_memory(vk, needs.memoryTypeBits, 0u, &allocation.memoryTypeIndex)) goto fail;
    if (vk->AllocateMemory(vk->device, &allocation, NULL, &t->memory) != VK_SUCCESS) { t->memory = VK_NULL_HANDLE; goto fail; }
    if (vk->BindImageMemory(vk->device, t->handle, t->memory, 0u) != VK_SUCCESS) goto fail;
    const VkImageViewCreateInfo view = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO, .image = t->handle, .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = VK_FORMAT_R8G8B8A8_SRGB, .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0u, 1u, 0u, 1u } };
    if (vk->CreateImageView(vk->device, &view, NULL, &t->view) != VK_SUCCESS) { t->view = VK_NULL_HANDLE; goto fail; }
    const VkDescriptorPoolSize pool_size = { VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1u };
    const VkDescriptorPoolCreateInfo pool = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1u, .poolSizeCount = 1u, .pPoolSizes = &pool_size };
    if (vk->CreateDescriptorPool(vk->device, &pool, NULL, &t->pool) != VK_SUCCESS) { t->pool = VK_NULL_HANDLE; goto fail; }
    const VkDescriptorSetAllocateInfo set = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = t->pool,
        .descriptorSetCount = 1u, .pSetLayouts = &s->set_layout };
    if (vk->AllocateDescriptorSets(vk->device, &set, &t->set) != VK_SUCCESS) goto fail;
    const VkDescriptorImageInfo sampled = { s->sampler, t->view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
    const VkWriteDescriptorSet write = {
        .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = t->set, .descriptorCount = 1u,
        .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, .pImageInfo = &sampled };
    vk->UpdateDescriptorSets(vk->device, 1u, &write, 0u, NULL);
    t->next = s->textures;
    s->textures = t;
    return t;
fail:
    SHAPES_LOG("can't create a %ux%u texture", width, height);
    free_texture(vk, t, true);
    return NULL;
}

static bool create_pipeline(Shapes *s, VkRenderPass render_pass) {
    const BloodVkTextVk *vk = &s->vk;
    const VkShaderModuleCreateInfo sources[2] = {
        { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(k_shapes_vert_spv), .pCode = k_shapes_vert_spv },
        { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(k_shapes_frag_spv), .pCode = k_shapes_frag_spv },
    };
    VkShaderModule modules[2] = { VK_NULL_HANDLE, VK_NULL_HANDLE };
    if (vk->CreateShaderModule(vk->device, &sources[0], NULL, &modules[0]) != VK_SUCCESS) return false;
    if (vk->CreateShaderModule(vk->device, &sources[1], NULL, &modules[1]) != VK_SUCCESS) {
        vk->DestroyShaderModule(vk->device, modules[0], NULL);
        return false;
    }
    const VkPipelineShaderStageCreateInfo stages[2] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = modules[0], .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = modules[1], .pName = "main" },
    };
    VkVertexInputAttributeDescription attributes[9]; // Shape is nine 16-byte fields, in shader order.
    for (uint32_t i = 0u; i < 9u; i += 1u) {
        attributes[i] = (VkVertexInputAttributeDescription){
            i, 0u, i == 8u ? VK_FORMAT_R32G32B32A32_UINT : VK_FORMAT_R32G32B32A32_SFLOAT, i * 16u };
    }
    static_assert(sizeof(Shape) == 9u * 16u, "Shape size must match the attributes");
    static_assert(offsetof(Shape, meta) == 8u * 16u, "Shape.meta offset must match the attributes");
    const VkVertexInputBindingDescription binding = { 0u, sizeof(Shape), VK_VERTEX_INPUT_RATE_INSTANCE };
    const VkPipelineVertexInputStateCreateInfo input = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO,
        .vertexBindingDescriptionCount = 1u, .pVertexBindingDescriptions = &binding,
        .vertexAttributeDescriptionCount = 9u, .pVertexAttributeDescriptions = attributes };
    const VkPipelineInputAssemblyStateCreateInfo assembly = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO, .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    const VkPipelineViewportStateCreateInfo viewport = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO, .viewportCount = 1u, .scissorCount = 1u };
    const VkDynamicState dynamic_states[2] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    const VkPipelineDynamicStateCreateInfo dynamic = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO, .dynamicStateCount = 2u, .pDynamicStates = dynamic_states };
    const VkPipelineRasterizationStateCreateInfo raster = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO, .polygonMode = VK_POLYGON_MODE_FILL,
        .cullMode = VK_CULL_MODE_NONE, .frontFace = VK_FRONT_FACE_CLOCKWISE, .lineWidth = 1.0f };
    const VkPipelineMultisampleStateCreateInfo samples = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO, .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const VkPipelineColorBlendAttachmentState over = {
        .blendEnable = VK_TRUE, .srcColorBlendFactor = VK_BLEND_FACTOR_ONE,
        .dstColorBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA, .colorBlendOp = VK_BLEND_OP_ADD,
        .srcAlphaBlendFactor = VK_BLEND_FACTOR_ONE, .dstAlphaBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA,
        .alphaBlendOp = VK_BLEND_OP_ADD,
        .colorWriteMask = VK_COLOR_COMPONENT_R_BIT | VK_COLOR_COMPONENT_G_BIT | VK_COLOR_COMPONENT_B_BIT | VK_COLOR_COMPONENT_A_BIT };
    const VkPipelineColorBlendStateCreateInfo blend = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO, .attachmentCount = 1u, .pAttachments = &over };
    const VkGraphicsPipelineCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .stageCount = 2u, .pStages = stages,
        .pVertexInputState = &input, .pInputAssemblyState = &assembly, .pViewportState = &viewport,
        .pRasterizationState = &raster, .pMultisampleState = &samples, .pColorBlendState = &blend,
        .pDynamicState = &dynamic, .layout = s->layout, .renderPass = render_pass };
    VkPipeline pipeline = VK_NULL_HANDLE;
    bool ok = vk->CreateGraphicsPipelines(vk->device, VK_NULL_HANDLE, 1u, &info, NULL, &pipeline) == VK_SUCCESS;
    vk->DestroyShaderModule(vk->device, modules[1], NULL);
    vk->DestroyShaderModule(vk->device, modules[0], NULL);
    if (ok) s->pipeline = pipeline;
    return ok;
}

void shapes_set_render_pass(Shapes *s, VkRenderPass render_pass) {
    if (s == NULL) return;
    if (s->pipeline != VK_NULL_HANDLE) s->vk.DestroyPipeline(s->vk.device, s->pipeline, NULL);
    s->pipeline = VK_NULL_HANDLE;
    if (render_pass != VK_NULL_HANDLE && !create_pipeline(s, render_pass)) SHAPES_LOG("can't create the shapes pipeline");
}

Shapes *shapes_create(const BloodVkTextVk *vk, PFN_vkCmdDraw draw, VkRenderPass render_pass) {
    Shapes *s = calloc(1u, sizeof(*s));
    if (s == NULL) return NULL;
    s->vk = *vk;
    s->draw = draw;
    const VkSamplerCreateInfo sampler = {
        .sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO, .magFilter = VK_FILTER_LINEAR, .minFilter = VK_FILTER_LINEAR,
        .addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
        .addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .maxAnisotropy = 1.0f };
    const VkDescriptorSetLayoutBinding binding = {
        0u, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1u, VK_SHADER_STAGE_FRAGMENT_BIT, NULL };
    const VkDescriptorSetLayoutCreateInfo set_layout = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 1u, .pBindings = &binding };
    if (vk->CreateSampler(vk->device, &sampler, NULL, &s->sampler) != VK_SUCCESS) { s->sampler = VK_NULL_HANDLE; goto fail; }
    if (vk->CreateDescriptorSetLayout(vk->device, &set_layout, NULL, &s->set_layout) != VK_SUCCESS) {
        s->set_layout = VK_NULL_HANDLE;
        goto fail;
    }
    const VkPushConstantRange push = { VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0u, sizeof(BloodVkTextPush) };
    const VkPipelineLayoutCreateInfo layout = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1u, .pSetLayouts = &s->set_layout,
        .pushConstantRangeCount = 1u, .pPushConstantRanges = &push };
    if (vk->CreatePipelineLayout(vk->device, &layout, NULL, &s->layout) != VK_SUCCESS) { s->layout = VK_NULL_HANDLE; goto fail; }
    s->blank = create_texture(s, (const uint8_t[4]){ 255u, 255u, 255u, 255u }, 1u, 1u);
    if (s->blank == NULL) goto fail;
    shapes_set_render_pass(s, render_pass);
    return s;
fail:
    SHAPES_LOG("images, icons and shapes are unavailable");
    shapes_destroy(s, true);
    return NULL;
}

void shapes_destroy(Shapes *s, bool gpu_idle) {
    if (s == NULL) return;
    const BloodVkTextVk *vk = &s->vk;
    while (s->retired != NULL) {
        Retired *r = s->retired;
        s->retired = r->next;
        if (r->texture != NULL) free_texture(vk, r->texture, gpu_idle);
        else if (gpu_idle) free_buffer(vk, r->buffer, r->memory);
        free(r);
    }
    while (s->textures != NULL) {
        Texture *t = s->textures;
        s->textures = t->next;
        free_texture(vk, t, gpu_idle);
    }
    if (gpu_idle) {
        for (uint32_t i = 0u; i < SLOTS; i += 1u) free_buffer(vk, s->vertices[i].buffer, s->vertices[i].memory);
        if (s->pipeline != VK_NULL_HANDLE) vk->DestroyPipeline(vk->device, s->pipeline, NULL);
        if (s->layout != VK_NULL_HANDLE) vk->DestroyPipelineLayout(vk->device, s->layout, NULL);
        if (s->set_layout != VK_NULL_HANDLE) vk->DestroyDescriptorSetLayout(vk->device, s->set_layout, NULL);
        if (s->sampler != VK_NULL_HANDLE) vk->DestroySampler(vk->device, s->sampler, NULL);
    }
    free(s->list);
    free(s->sorted);
    free(s->list_textures);
    free(s->list_buckets);
    free(s->draws);
    free(s);
}

// ---- Textures in use ----------------------------------------------------------------------------

/// Hands over a texture, or a buffer when `texture` is NULL, to be freed once `waiting` slots finish.
static void retire(Shapes *s, Texture *texture, VkBuffer buffer, VkDeviceMemory memory, uint32_t waiting) {
    Retired *r = malloc(sizeof(*r));
    if (r == NULL) { SHAPES_LOG("out of memory; leaking a GPU object"); return; }
    *r = (Retired){ .texture = texture, .buffer = buffer, .memory = memory, .waiting = waiting, .next = s->retired };
    s->retired = r;
}

/// Frees what frame `slot`, whose fence was just waited on, was the last to need.
static void free_retired(Shapes *s, uint32_t slot) {
    for (Retired **link = &s->retired; *link != NULL;) {
        Retired *r = *link;
        r->waiting &= ~(1u << slot);
        if (r->waiting != 0u) { link = &r->next; continue; }
        *link = r->next;
        if (r->texture != NULL) free_texture(&s->vk, r->texture, true);
        else free_buffer(&s->vk, r->buffer, r->memory);
        free(r);
    }
}

/// Drops pictures the app freed or replaced, and icons not drawn for a while.
static void drop_unused(Shapes *s) {
    for (Texture **link = &s->textures; *link != NULL;) {
        Texture *t = *link;
        bool stale = t == s->blank ? false
            : t->icon != NULL ? s->frame_number - t->last_used > 600u
            : g_pictures[t->image - 1u].version != t->version;
        if (!stale) { link = &t->next; continue; }
        *link = t->next;
        retire(s, t, VK_NULL_HANDLE, VK_NULL_HANDLE, (1u << SLOTS) - 1u);
    }
}

static Texture *picture_texture(Shapes *s, uint32_t image) {
    if (image == 0u || image > MAX_PICTURES || g_pictures[image - 1u].rgba == NULL) return NULL;
    for (Texture *t = s->textures; t != NULL; t = t->next) {
        if (t->icon == NULL && t->image == image) return t;
    }
    const Picture *picture = &g_pictures[image - 1u];
    Texture *t = create_texture(s, picture->rgba, picture->width, picture->height);
    if (t != NULL) {
        t->image = image;
        t->version = picture->version;
    }
    return t;
}

static void log_unknown_symbol(const char *name) {
    static char seen[32][48];
    static uint32_t count;
    for (uint32_t i = 0u; i < count; i += 1u) if (strncmp(seen[i], name, sizeof(seen[i]) - 1u) == 0) return;
    if (count == 32u) return;
    strncpy(seen[count++], name, sizeof(seen[0]) - 1u);
    SHAPES_LOG("no Android drawing for the symbol \"%s\"; see symbols.c", name);
}

static Texture *icon_texture(Shapes *s, const char *name, bool emoji, uint32_t width, uint32_t height, float size, uint32_t weight) {
    char key[320];
    int length = snprintf(key, sizeof(key), "%c%u %u %.1f %u %s", emoji ? 'e' : 's', width, height, (double)size, weight, name);
    if (length < 0 || (size_t)length >= sizeof(key)) return NULL;
    for (Texture *t = s->textures; t != NULL; t = t->next) {
        if (t->icon != NULL && strcmp(t->icon, key) == 0) return t;
    }
    if (!emoji && !symbol_exists(name)) { log_unknown_symbol(name); return NULL; }
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) return NULL;
    uint8_t *rgba = emoji ? emoji_draw(activity->env, name, width, height, size)
                          : symbol_draw(activity->env, name, width, height, size, weight);
    if (rgba == NULL) return NULL;
    char *icon = strdup(key);
    Texture *t = icon != NULL ? create_texture(s, rgba, width, height) : NULL;
    free(rgba);
    if (t != NULL) t->icon = icon; else free(icon);
    return t;
}

// ---- Building a frame ---------------------------------------------------------------------------

static bool finite4(const float v[4]) { return isfinite(v[0]) && isfinite(v[1]) && isfinite(v[2]) && isfinite(v[3]); }
static bool all_zero(const float v[4]) { return v[0] == 0.0f && v[1] == 0.0f && v[2] == 0.0f && v[3] == 0.0f; }

static void read_halves(float out[4], const blood_f16x4 *in) {
    uint16_t halves[4];
    memcpy(halves, in, sizeof(halves));
    for (int i = 0; i < 4; i += 1) {
        __fp16 half;
        memcpy(&half, &halves[i], sizeof(half));
        out[i] = isfinite((float)half) ? (float)half : 0.0f;
    }
}

/// Finds a clip. Returns false when nothing inside it can show.
static bool set_clip(Shape *shape, const float rect[4], const float *radii) {
    if (all_zero(rect)) return true; // Unclipped.
    if (!finite4(rect) || !(rect[2] > 0.0f) || !(rect[3] > 0.0f)) return false;
    memcpy(shape->clip, rect, sizeof(shape->clip));
    for (int i = 0; radii != NULL && i < 4; i += 1) {
        shape->clip_radii[i] = isfinite(radii[i]) && radii[i] > 0.0f ? radii[i] : 0.0f;
    }
    return true;
}

static bool set_indexed_clip(Shape *shape, const ShapesFrame *f, uint32_t index) {
    if (index == UI_NO_CLIP) return true;
    if (f->clips == NULL || index >= f->clip_count || index >= UI_CLIP_CAP) return false;
    float rect[4], radii[4];
    memcpy(rect, &f->clips[index].rect, sizeof(rect));
    memcpy(radii, &f->clips[index].radii, sizeof(radii));
    return set_clip(shape, rect, radii);
}

static bool reserve(Shapes *s, uint32_t capacity) {
    if (capacity <= s->capacity) return true;
    Shape *list = realloc(s->list, capacity * sizeof(*list));
    if (list != NULL) s->list = list;
    Shape *sorted = realloc(s->sorted, capacity * sizeof(*sorted));
    if (sorted != NULL) s->sorted = sorted;
    Texture **textures = realloc(s->list_textures, capacity * sizeof(*textures));
    if (textures != NULL) s->list_textures = textures;
    uint32_t *buckets = realloc(s->list_buckets, capacity * sizeof(*buckets));
    if (buckets != NULL) s->list_buckets = buckets;
    Draw *draws = realloc(s->draws, capacity * sizeof(*draws));
    if (draws != NULL) s->draws = draws;
    if (list == NULL || sorted == NULL || textures == NULL || buckets == NULL || draws == NULL) return false;
    s->capacity = capacity;
    return true;
}

static void add(Shapes *s, const Shape *shape, Texture *texture, bool overlay, uint32_t band) {
    if (!finite4(shape->box) || !(shape->box[2] > 0.0f) || !(shape->box[3] > 0.0f)) return;
    texture->last_used = s->frame_number;
    s->list[s->count] = *shape;
    s->list_textures[s->count] = texture;
    s->list_buckets[s->count] = (overlay ? 256u : 0u) + (band & 255u);
    s->count += 1u;
}

static void set_bounds(Shape *shape, const float (*points)[2], int count, float pad) {
    float lo[2] = { points[0][0], points[0][1] }, hi[2] = { points[0][0], points[0][1] };
    for (int i = 1; i < count; i += 1) {
        for (int k = 0; k < 2; k += 1) {
            lo[k] = fminf(lo[k], points[i][k]);
            hi[k] = fmaxf(hi[k], points[i][k]);
        }
    }
    shape->box[0] = lo[0] - pad;
    shape->box[1] = lo[1] - pad;
    shape->box[2] = hi[0] - lo[0] + 2.0f * pad;
    shape->box[3] = hi[1] - lo[1] + 2.0f * pad;
}

static void add_triangle(Shapes *s, const ShapesFrame *f, const TriInst *t) {
    Shape shape = { .meta = { TRIANGLE, t->meta[1] } };
    if (!set_indexed_clip(&shape, f, t->meta[0])) return;
    float points[3][2];
    memcpy(points[0], &t->a, sizeof(points[0]));
    memcpy(points[1], &t->b, sizeof(points[1]));
    memcpy(points[2], &t->c, sizeof(points[2]));
    memcpy(shape.p, points[0], sizeof(shape.p)); // a and b
    memcpy(shape.q, points[2], sizeof(points[2]));
    read_halves(shape.c0, &t->ink_a);
    read_halves(shape.c1, &t->ink_b);
    read_halves(shape.c2, &t->ink_c);
    set_bounds(&shape, points, 3, 1.5f);
    add(s, &shape, s->blank, (t->meta[1] & UI_FLAG_OVERLAY) != 0u, ui_tri_band(t));
}

static void add_stroke(Shapes *s, const ShapesFrame *f, const StrokeInst *t) {
    Shape shape = { .meta = { STROKE, t->meta[1], t->meta[2], t->meta[3] } };
    if (!set_indexed_clip(&shape, f, t->meta[0])) return;
    memcpy(shape.p, &t->ctrl, sizeof(shape.p));
    memcpy(shape.q, &t->end_w, sizeof(shape.q));
    read_halves(shape.c0, &t->ink);
    read_halves(shape.c1, &t->arc);
    float pad = shape.q[2] + 2.0f;
    if (t->meta[3] == 2u) { // An arc: center, angles, radius.
        const float center[1][2] = { { shape.p[0], shape.p[1] } };
        set_bounds(&shape, center, 1, shape.q[0] + pad);
    } else {
        const float points[3][2] = { { shape.p[0], shape.p[1] }, { shape.p[2], shape.p[3] }, { shape.q[0], shape.q[1] } };
        set_bounds(&shape, points, 3, pad);
    }
    add(s, &shape, s->blank, (t->meta[2] & UI_STROKE_OVERLAY) != 0u, ui_stroke_band(t));
}

static void add_picture(Shapes *s, const ShapesFrame *f, const ImageInst *t) {
    Shape shape = { .meta = { PICTURE } };
    float clip[4];
    memcpy(clip, &t->clip, sizeof(clip));
    if (!((t->flags & UI_FLAG_CLIP_INDEX) != 0u ? set_indexed_clip(&shape, f, t->flags >> 16u) : set_clip(&shape, clip, NULL))) return;
    Texture *texture = picture_texture(s, t->image);
    if (texture == NULL) return;
    memcpy(shape.box, &t->rect, sizeof(shape.box));
    memcpy(shape.p, &t->uv, sizeof(shape.p));
    read_halves(shape.c0, &t->tint);
    add(s, &shape, texture, (t->flags & UI_FLAG_OVERLAY) != 0u, ui_draw_band(t->flags));
}

static float linear(uint8_t srgb) {
    float v = (float)srgb / 255.0f;
    return v <= 0.04045f ? v / 12.92f : powf((v + 0.055f) / 1.055f, 2.4f);
}

static void add_icon(Shapes *s, const ShapesFrame *f, const IconRun *t) {
    uint32_t kind = t->kind & UI_ICON_KIND_MASK;
    if ((kind != UI_ICON_SYMBOL && kind != UI_ICON_EMOJI) || t->rgba[3] == 0u || t->byte_len == 0u ||
        t->byte_len > 255u || f->text == NULL || (uint64_t)t->byte_off + t->byte_len > f->text_length) return;
    Shape shape = { .p = { 0.0f, 0.0f, 1.0f, 1.0f } };
    float clip[4];
    memcpy(clip, &t->clip, sizeof(clip));
    if ((t->kind & UI_ICON_CLIP_INDEX) != 0u) {
        uint32_t index;
        memcpy(&index, &t->clip, sizeof(index));
        if (!set_indexed_clip(&shape, f, index)) return;
    } else if (!set_clip(&shape, clip, NULL)) {
        return;
    }
    memcpy(shape.box, &t->rect, sizeof(shape.box));
    if (!finite4(shape.box) || !(shape.box[2] > 0.5f) || !(shape.box[3] > 0.5f)) return;

    char name[256];
    memcpy(name, f->text + t->byte_off, t->byte_len);
    name[t->byte_len] = '\0';
    float width = fminf(MAX_ICON_PIXELS, fmaxf(1.0f, roundf(shape.box[2] * f->scale)));
    float height = fminf(MAX_ICON_PIXELS, fmaxf(1.0f, roundf(shape.box[3] * f->scale)));
    // An SF Symbol is a little taller than its point size. With no size given, it fills the box.
    float size = t->size_milli > 0u ? (float)t->size_milli / 16.0f * f->scale * 1.2f : fminf(width, height);
    Texture *texture = icon_texture(
        s, name, kind == UI_ICON_EMOJI, (uint32_t)width, (uint32_t)height, fminf(size, fminf(width, height)), t->weight & 3u);
    if (texture == NULL) return;

    // Draw on whole pixels, or a one-pixel line blurs into two.
    shape.box[0] = roundf(shape.box[0] * f->scale) / f->scale;
    shape.box[1] = roundf(shape.box[1] * f->scale) / f->scale;
    shape.box[2] = width / f->scale;
    shape.box[3] = height / f->scale;
    float alpha = (float)t->rgba[3] / 255.0f;
    shape.meta[0] = kind == UI_ICON_EMOJI ? PICTURE : MASK;
    for (int i = 0; i < 3; i += 1) shape.c0[i] = kind == UI_ICON_EMOJI ? alpha : linear(t->rgba[i]) * alpha;
    shape.c0[3] = alpha;
    add(s, &shape, texture, (t->kind & UI_ICON_OVERLAY) != 0u, ui_icon_band(t));
}

/// Groups the list by draw order, keeping the order within each bucket, and works out the draw calls.
static void sort_into_draws(Shapes *s) {
    uint32_t start[BUCKETS + 1u] = { 0u };
    for (uint32_t i = 0u; i < s->count; i += 1u) start[s->list_buckets[i] + 1u] += 1u;
    for (uint32_t b = 0u; b < BUCKETS; b += 1u) start[b + 1u] += start[b];
    uint32_t next[BUCKETS];
    memcpy(next, start, sizeof(next));
    // `draws` briefly holds one entry per shape, by sorted position, then neighbors are merged in place.
    for (uint32_t i = 0u; i < s->count; i += 1u) {
        uint32_t at = next[s->list_buckets[i]]++;
        s->sorted[at] = s->list[i];
        s->draws[at] = (Draw){ at, 1u, s->list_textures[i] };
    }
    s->draw_count = 0u;
    for (uint32_t b = 0u; b < BUCKETS; b += 1u) {
        s->bucket_start[b] = s->draw_count;
        for (uint32_t i = start[b]; i < start[b + 1u]; i += 1u) {
            Draw one = s->draws[i];
            Draw *last = s->draw_count > s->bucket_start[b] ? &s->draws[s->draw_count - 1u] : NULL;
            if (last != NULL && last->texture == one.texture) last->count += 1u;
            else s->draws[s->draw_count++] = one;
        }
    }
    s->bucket_start[BUCKETS] = s->draw_count;
}

static bool upload_vertices(Shapes *s, uint32_t slot) {
    if (s->vertices[slot].capacity < s->count) {
        uint32_t capacity = s->count * 2u;
        free_buffer(&s->vk, s->vertices[slot].buffer, s->vertices[slot].memory); // This slot is idle.
        s->vertices[slot].capacity = 0u;
        if (!create_buffer(&s->vk, (VkDeviceSize)capacity * sizeof(Shape), VK_BUFFER_USAGE_VERTEX_BUFFER_BIT,
                &s->vertices[slot].buffer, &s->vertices[slot].memory, &s->vertices[slot].mapped)) return false;
        s->vertices[slot].capacity = capacity;
    }
    memcpy(s->vertices[slot].mapped, s->sorted, s->count * sizeof(Shape));
    return true;
}

void shapes_prepare(Shapes *s, uint32_t slot, const ShapesFrame *f) {
    if (s == NULL) return;
    s->slot = slot;
    s->frame_number += 1u;
    s->count = 0u;
    s->draw_count = 0u;
    memset(s->bucket_start, 0, sizeof(s->bucket_start));
    free_retired(s, slot);
    drop_unused(s);
    uint64_t total = (uint64_t)f->triangle_count + f->stroke_count + f->image_count + f->icon_count;
    if (total == 0u || total > 1u << 20 || s->pipeline == VK_NULL_HANDLE || !(f->scale > 0.0f) || !reserve(s, (uint32_t)total)) return;
    // Within a bucket the order is triangles, images, strokes, icons, as on iOS.
    for (uint32_t i = 0u; i < f->triangle_count; i += 1u) add_triangle(s, f, &f->triangles[i]);
    for (uint32_t i = 0u; i < f->image_count; i += 1u) add_picture(s, f, &f->images[i]);
    for (uint32_t i = 0u; i < f->stroke_count; i += 1u) add_stroke(s, f, &f->strokes[i]);
    for (uint32_t i = 0u; i < f->icon_count; i += 1u) add_icon(s, f, &f->icons[i]);
    if (s->count == 0u) return;
    sort_into_draws(s);
    if (!upload_vertices(s, slot)) {
        s->draw_count = 0u;
        memset(s->bucket_start, 0, sizeof(s->bucket_start));
    }
}

// ---- Recording ----------------------------------------------------------------------------------

static void change_layout(Shapes *s, VkCommandBuffer commands, const Texture *t, VkImageLayout from, VkImageLayout to,
    VkAccessFlags before, VkAccessFlags after, VkPipelineStageFlags from_stage, VkPipelineStageFlags to_stage) {
    const VkImageMemoryBarrier barrier = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .srcAccessMask = before, .dstAccessMask = after,
        .oldLayout = from, .newLayout = to, .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .image = t->handle,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0u, 1u, 0u, 1u } };
    s->vk.CmdPipelineBarrier(commands, from_stage, to_stage, 0u, 0u, NULL, 0u, NULL, 1u, &barrier);
}

void shapes_record_uploads(Shapes *s, VkCommandBuffer commands) {
    if (s == NULL) return;
    for (Texture *t = s->textures; t != NULL; t = t->next) {
        t->recorded = false;
        if (t->uploaded) continue;
        change_layout(s, commands, t, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
            0u, VK_ACCESS_TRANSFER_WRITE_BIT, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT);
        const VkBufferImageCopy copy = {
            .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0u, 0u, 1u }, .imageExtent = { t->width, t->height, 1u } };
        s->vk.CmdCopyBufferToImage(commands, t->staging, t->handle, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1u, &copy);
        change_layout(s, commands, t, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
            VK_ACCESS_TRANSFER_WRITE_BIT, VK_ACCESS_SHADER_READ_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT);
        t->recorded = true;
    }
}

void shapes_submitted(Shapes *s) {
    if (s == NULL) return;
    for (Texture *t = s->textures; t != NULL; t = t->next) {
        if (!t->recorded) continue;
        t->recorded = false;
        t->uploaded = true;
        retire(s, NULL, t->staging, t->staging_memory, 1u << s->slot);
        t->staging = VK_NULL_HANDLE;
        t->staging_memory = VK_NULL_HANDLE;
    }
}

bool shapes_has_any(const Shapes *s) { return s != NULL && s->draw_count > 0u; }

bool shapes_draw(Shapes *s, VkCommandBuffer commands, uint32_t bucket, const BloodVkTextPush *push) {
    if (s == NULL || bucket >= BUCKETS || s->bucket_start[bucket] == s->bucket_start[bucket + 1u]) return false;
    const VkDeviceSize offset = 0u;
    s->vk.CmdBindPipeline(commands, VK_PIPELINE_BIND_POINT_GRAPHICS, s->pipeline);
    s->vk.CmdPushConstants(commands, s->layout, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0u, sizeof(*push), push);
    s->vk.CmdBindVertexBuffers(commands, 0u, 1u, &s->vertices[s->slot].buffer, &offset);
    for (uint32_t i = s->bucket_start[bucket]; i < s->bucket_start[bucket + 1u]; i += 1u) {
        const Draw *d = &s->draws[i];
        s->vk.CmdBindDescriptorSets(commands, VK_PIPELINE_BIND_POINT_GRAPHICS, s->layout, 0u, 1u, &d->texture->set, 0u, NULL);
        s->draw(commands, 6u, d->count, 0u, d->first);
    }
    return true;
}
