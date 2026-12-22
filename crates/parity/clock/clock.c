// Gives the bot process clocks that the harness controls.
//
// The harness mounts this library in the bot container (LD_PRELOAD) with a file next to it, see
// `struct shared_clock`. Both clocks stand still. When the bot waits for a timer in its event loop,
// the library writes down when the wait ends, and the harness moves the clocks to that time. So the
// bot sees exact times, and nobody waits.
//
// Other timed waits, such as those of the garbage collector, run in real time.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/futex.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/epoll.h>
#include <sys/inotify.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

#define NANOS 1000000000LL
#define SLOTS 256
#define CLOCK_PATH "/parity/clock"
// The shortest real time of a wait outside of an event loop, in nanoseconds.
#define SHORTEST_WAIT (50 * 1000000LL)
#define ROUNDING 1000000LL
#define MANY_READS 1000000

struct shared_clock {
  int64_t start; // Wall time at the start of the scenario, in nanoseconds.
  int64_t now;   // Nanoseconds since then.
  int64_t used;  // Number of slots that threads took.
  int64_t reserved;
  int64_t deadlines[SLOTS]; // When the wait of a thread ends. 0 when it does not wait.
};

static struct shared_clock *shared;
// Makes the monotonic clock start where the real one is.
static int64_t monotonic_offset;

static int (*real_gettime)(clockid_t, struct timespec *);
static int (*real_epoll_pwait)(int, struct epoll_event *, int, int, const sigset_t *);
static int (*real_cond_timedwait)(pthread_cond_t *, pthread_mutex_t *, const struct timespec *);
static int (*real_nanosleep)(clockid_t, int, const struct timespec *, struct timespec *);
static long (*real_syscall)(long, ...);

static int64_t to_nanos(const struct timespec *time) {
  return (int64_t)time->tv_sec * NANOS + time->tv_nsec;
}

static struct timespec to_timespec(int64_t nanos) {
  return (struct timespec){.tv_sec = nanos / NANOS, .tv_nsec = nanos % NANOS};
}

static int64_t passed(void) { return __atomic_load_n(&shared->now, __ATOMIC_SEQ_CST); }

static int is_wall(clockid_t id) { return id == CLOCK_REALTIME || id == CLOCK_REALTIME_COARSE; }

// Reads of the monotonic clock in this turn of an event loop.
static __thread int64_t reads;

// The clock creeps when a thread reads it very often in one turn of its event loop. JavaScriptCore can
// arm a timer again that ended one rounding error too early, and it would do so without end while the
// clock stands still.
static int64_t monotonic_now(void) {
  static __thread int64_t last;
  int64_t now = passed() + monotonic_offset;
  if (now > last) {
    last = now;
    reads = 0;
  } else if (++reads % MANY_READS == 0) {
    int64_t doublings = reads / MANY_READS;
    last += 1000LL << (doublings < 10 ? doublings : 10);
  }
  return last;
}

static int64_t clock_now(clockid_t id) { return is_wall(id) ? passed() + shared->start : monotonic_now(); }

static int64_t real_now(clockid_t id) {
  struct timespec now;
  real_gettime(id, &now);
  return to_nanos(&now);
}

// Bun calls epoll_pwait2 without the C library, so this library cannot see it. The kernel sends SIGSYS
// instead of doing the call, and this handler does the wait. The result goes where Bun expects the
// result of the call.
static void answer_epoll_pwait2(int signal, siginfo_t *info, void *context) {
  (void)signal;
  (void)info;
  greg_t *registers = ((ucontext_t *)context)->uc_mcontext.gregs;
  int saved = errno;
  int found = epoll_pwait2((int)registers[REG_RDI], (struct epoll_event *)registers[REG_RSI], (int)registers[REG_RDX],
                           (const struct timespec *)registers[REG_R10], (const sigset_t *)registers[REG_R8]);
  registers[REG_RAX] = found < 0 ? -errno : found;
  errno = saved;
}

static void catch_epoll_pwait2(void) {
  struct sigaction action = {.sa_sigaction = answer_epoll_pwait2, .sa_flags = SA_SIGINFO | SA_RESTART};
  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_epoll_pwait2, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRAP),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = {.len = sizeof(filter) / sizeof(filter[0]), .filter = filter};
  if (sigaction(SIGSYS, &action, 0) || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
      prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program))
    abort();
}

__attribute__((constructor)) static void prepare(void) {
  if (real_syscall) return;
  real_gettime = dlsym(RTLD_NEXT, "clock_gettime");
  real_epoll_pwait = dlsym(RTLD_NEXT, "epoll_pwait");
  real_cond_timedwait = dlsym(RTLD_NEXT, "pthread_cond_timedwait");
  real_nanosleep = dlsym(RTLD_NEXT, "clock_nanosleep");
  real_syscall = dlsym(RTLD_NEXT, "syscall");
  int fd = open(CLOCK_PATH, O_RDWR | O_CLOEXEC);
  if (fd < 0) return;
  void *map = mmap(0, sizeof(struct shared_clock), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  close(fd);
  if (map == MAP_FAILED) return;
  monotonic_offset = real_now(CLOCK_MONOTONIC) - ((struct shared_clock *)map)->now;
  shared = map;
  catch_epoll_pwait2();
}

// ---- Reading the clocks ----

int clock_gettime(clockid_t id, struct timespec *out) {
  prepare();
  switch (id) {
    case CLOCK_REALTIME:
    case CLOCK_REALTIME_COARSE:
    case CLOCK_MONOTONIC:
    case CLOCK_MONOTONIC_COARSE:
    case CLOCK_MONOTONIC_RAW:
    case CLOCK_BOOTTIME:
      if (!shared) break;
      *out = to_timespec(clock_now(id));
      return 0;
    default: // CPU time clocks stay as they are.
      break;
  }
  return real_gettime(id, out);
}

int gettimeofday(struct timeval *out, void *zone) {
  (void)zone;
  struct timespec now;
  int result = clock_gettime(CLOCK_REALTIME, &now);
  if (result == 0) {
    out->tv_sec = now.tv_sec;
    out->tv_usec = now.tv_nsec / 1000;
  }
  return result;
}

time_t time(time_t *out) {
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  if (out) *out = now.tv_sec;
  return now.tv_sec;
}

// ---- Event loops ----

static int64_t *own_slot(void) {
  static __thread int64_t *slot;
  if (!slot) {
    int64_t index = __atomic_fetch_add(&shared->used, 1, __ATOMIC_SEQ_CST);
    slot = &shared->deadlines[index % SLOTS];
  }
  return slot;
}

// A descriptor that can be read after the harness wrote to the clock file. A thread that looks at the
// clock again and again would never be idle on a machine with much to do.
static int own_alarm(void) {
  static __thread int alarm = -1;
  if (alarm < 0) {
    alarm = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (alarm < 0 || inotify_add_watch(alarm, CLOCK_PATH, IN_MODIFY) < 0) abort();
  }
  return alarm;
}

// Waits for events, or until the harness moves the clock over the end of the wait.
static int wait_events(int epoll, struct epoll_event *events, int count, int64_t nanos, const sigset_t *mask) {
  int64_t deadline = passed() + nanos;
  int64_t *slot = own_slot();
  struct pollfd sources[2] = {{.fd = epoll, .events = POLLIN}, {.fd = own_alarm(), .events = POLLIN}};
  __atomic_store_n(slot, deadline, __ATOMIC_SEQ_CST);
  int found = real_epoll_pwait(epoll, events, count, 0, mask);
  while (found == 0 && passed() < deadline) {
    if (ppoll(sources, 2, 0, mask) < 0) {
      found = -1;
      break;
    }
    char changes[1024];
    while (read(sources[1].fd, changes, sizeof(changes)) > 0) {}
    found = real_epoll_pwait(epoll, events, count, 0, mask);
  }
  __atomic_store_n(slot, 0, __ATOMIC_SEQ_CST);
  return found;
}

int epoll_pwait(int epoll, struct epoll_event *events, int count, int timeout, const sigset_t *mask) {
  prepare();
  reads = 0;
  if (!shared || timeout <= 0) return real_epoll_pwait(epoll, events, count, timeout, mask);
  return wait_events(epoll, events, count, timeout * (NANOS / 1000), mask);
}

int epoll_wait(int epoll, struct epoll_event *events, int count, int timeout) {
  return epoll_pwait(epoll, events, count, timeout, 0);
}

int epoll_pwait2(int epoll, struct epoll_event *events, int count, const struct timespec *timeout, const sigset_t *mask) {
  prepare();
  reads = 0;
  int64_t nanos = timeout ? to_nanos(timeout) : -1;
  if (nanos <= 0) return real_epoll_pwait(epoll, events, count, (int)nanos, mask);
  if (shared) return wait_events(epoll, events, count, nanos, mask);
  return real_epoll_pwait(epoll, events, count, (int)((nanos + 999999) / 1000000), mask);
}

// ---- Waits until a time ----

// The same moment on the real clock, but not at once. The clock of the bot stands still, so a thread
// that waits for the next microsecond would wake up and wait again without end. JavaScriptCore rounds
// such a time, and it can be a little in the past.
static struct timespec to_real(clockid_t id, const struct timespec *time) {
  int64_t wait = to_nanos(time) - clock_now(id);
  if (wait > -ROUNDING && wait < SHORTEST_WAIT) wait = SHORTEST_WAIT;
  return to_timespec(real_now(id) + wait);
}

int pthread_cond_timedwait(pthread_cond_t *condition, pthread_mutex_t *mutex, const struct timespec *until) {
  prepare();
  if (!shared) return real_cond_timedwait(condition, mutex, until);
  // The condition knows its clock, but it does not say which one. Wall times are much larger.
  clockid_t id = to_nanos(until) > shared->start / 2 ? CLOCK_REALTIME : CLOCK_MONOTONIC;
  struct timespec real = to_real(id, until);
  return real_cond_timedwait(condition, mutex, &real);
}

int clock_nanosleep(clockid_t id, int flags, const struct timespec *time, struct timespec *left) {
  prepare();
  if (!shared || !(flags & TIMER_ABSTIME)) return real_nanosleep(id, flags, time, left);
  struct timespec real = to_real(id, time);
  return real_nanosleep(id, flags, &real, left);
}

// Bun and the standard library of Rust call the kernel through this function.
long syscall(long number, ...) {
  prepare();
  long arguments[6];
  va_list list;
  va_start(list, number);
  for (int index = 0; index < 6; index++) arguments[index] = va_arg(list, long);
  va_end(list);
  if (shared && number == SYS_epoll_pwait2) {
    return epoll_pwait2((int)arguments[0], (struct epoll_event *)arguments[1], (int)arguments[2],
                        (const struct timespec *)arguments[3], (const sigset_t *)arguments[4]);
  }
  struct timespec real;
  const struct timespec *until = (const struct timespec *)arguments[3];
  if (shared && number == SYS_futex && until && (arguments[1] & FUTEX_CMD_MASK) == FUTEX_WAIT_BITSET) {
    real = to_real(arguments[1] & FUTEX_CLOCK_REALTIME ? CLOCK_REALTIME : CLOCK_MONOTONIC, until);
    arguments[3] = (long)&real;
  }
  return real_syscall(number, arguments[0], arguments[1], arguments[2], arguments[3], arguments[4], arguments[5]);
}
