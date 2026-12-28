#pragma once
#include "../preview/switch.h"

typedef int UEvent;
typedef int Mutex;
typedef struct { void (*run)(void *arg); void *arg; } Thread;
int threadCreate(Thread *, void (*run)(void *), void *, void *, size_t, int, int);
int threadStart(Thread *);
void threadWaitForExit(Thread *);
void threadClose(Thread *);
void mutexLock(Mutex *);
void mutexUnlock(Mutex *);
void ueventSignal(UEvent *);
void svcSleepThread(u64);
int fsdevCommitDevice(const char *);
