// Lets an app's tests link on a Mac. Blood builds what ios.blood exports into them, and nothing calls it there.
#include <stddef.h>
#include <stdint.h>

void venule_request(uint64_t handle, uint32_t id, const uint8_t *service, size_t service_length,
    const uint8_t *args, size_t args_length, const uint8_t *body, size_t body_length) {
    (void)handle; (void)id; (void)service; (void)service_length;
    (void)args; (void)args_length; (void)body; (void)body_length;
}
