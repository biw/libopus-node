/*
 * MSVC's ARM64 C frontend reports C2099 for floating-point static initializers
 * in this upstream table. Compiling the original translation unit as C++
 * preserves the table contents while allowing those initializers.
 */
extern "C" {
#include "../../opus/celt/quant_bands.c"
}
