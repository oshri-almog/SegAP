#pragma once
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#define CONFIG_LWIP_IPV6 1
#define getpeername stub_getpeername
#define getsockname stub_getsockname
int stub_getpeername(int fd, struct sockaddr *a, socklen_t *l);
int stub_getsockname(int fd, struct sockaddr *a, socklen_t *l);
#define LWIP_SOCKET_OFFSET 32
#define fcntl stub_fcntl
int stub_fcntl(int fd, int what, int arg);
