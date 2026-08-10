/*
 * MSVC's ARM64 C frontend reports C2099 for floating-point static initializers
 * in this upstream table. Compiling the original translation unit as C++
 * preserves the table contents while allowing those initializers.
 */
#include "../../opus/silk/tables_NLSF_CB_WB.c"
