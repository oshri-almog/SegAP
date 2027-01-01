#pragma once
#define lwip_ntohl(x) __builtin_bswap32(x)
#define lwip_htonl(x) __builtin_bswap32(x)
