#pragma once
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#define CONFIG_LWIP_IPV6 1
#define getpeername stub_getpeername
#define getsockname stub_getsockname
int stub_getpeername(int fd, struct sockaddr *a, socklen_t *l);
int stub_getsockname(int fd, struct sockaddr *a, socklen_t *l);
