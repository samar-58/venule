#pragma once

#include <stddef.h>
#include <stdint.h>

/// Reads what the app stored under `key`. The caller frees the result; NULL if there is nothing.
uint8_t *storage_read(const char *key, size_t *length);
