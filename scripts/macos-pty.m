// Bundled macOS terminal. stdin carries JSON lines, stdout carries raw PTY bytes.
#import <Foundation/Foundation.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/wait.h>
#include <unistd.h>
#include <util.h>

static volatile sig_atomic_t stopping;
static void stop(int sig) { (void)sig; stopping = 1; }

static int dimension(id value) {
    // Reject JSON booleans, floats and strings, even if convertible.
    if (![value isKindOfClass:[NSNumber class]] || !strchr("ilq", *[value objCType])) return 0;
    long long n = [value longLongValue];
    return n >= 1 && n <= 1000 ? (int)n : 0;
}

static unsigned char pending[256 * 1024];
static size_t queued;

static bool event(int master, const void *bytes, size_t length) {
    @autoreleasepool {
        NSData *data = [NSData dataWithBytes:bytes length:length];
        NSDictionary *msg = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        if (![msg isKindOfClass:[NSDictionary class]]) return false;
        NSString *text = msg[@"text"];
        if (text) {
            if (msg.count != 1 || ![text isKindOfClass:[NSString class]]) return false;
            NSData *input = [text dataUsingEncoding:NSUTF8StringEncoding];
            if (!input || input.length > 16384 || input.length > sizeof(pending) - queued) return false;
            if (input.length) memcpy(pending + queued, input.bytes, input.length);
            queued += input.length;
            return true;
        }
        int cols = dimension(msg[@"cols"]), rows = dimension(msg[@"rows"]);
        if (msg.count != 2 || !cols || !rows) return false;
        struct winsize size = { .ws_col = cols, .ws_row = rows };
        return ioctl(master, TIOCSWINSZ, &size) == 0;
    }
}

static bool nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags != -1 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

static bool retryable(void) { return errno == EINTR || errno == EAGAIN; }

static int relay(int master) {
    static unsigned char line[128 * 1024], output[32768];
    size_t used = 0, start = 0, end = 0;
    if (master >= FD_SETSIZE || !nonblocking(master) || !nonblocking(STDOUT_FILENO)) return 1;
    while (!stopping) {
        fd_set readers, writers;
        FD_ZERO(&readers);
        FD_ZERO(&writers);
        FD_SET(STDIN_FILENO, &readers);
        // Keep checking for parent EOF even if a noisy command fills stdout.
        if (start == end) FD_SET(master, &readers);
        else FD_SET(STDOUT_FILENO, &writers);
        if (queued) FD_SET(master, &writers);
        struct timeval timeout = { .tv_sec = 1 };
        if (select(master + 1, &readers, &writers, NULL, &timeout) < 0) {
            if (errno == EINTR) continue;
            return 1;
        }
        if (FD_ISSET(STDIN_FILENO, &readers)) {
            ssize_t count = read(STDIN_FILENO, line + used, sizeof(line) - used);
            if (count == 0 || (count < 0 && errno == ECONNRESET)) return 0;
            if (count < 0) {
                if (retryable()) continue;
                return 1;
            }
            used += count;
            size_t offset = 0;
            unsigned char *newline;
            while ((newline = memchr(line + offset, '\n', used - offset))) {
                if (!event(master, line + offset, newline - (line + offset))) return 1;
                offset = newline - line + 1;
            }
            used -= offset;
            if (used == sizeof(line)) return 1;
            if (offset && used) memmove(line, line + offset, used);
        }
        if (FD_ISSET(master, &readers)) {
            ssize_t n = read(master, output, sizeof(output));
            if (n == 0 || (n < 0 && errno == EIO)) return 0;
            if (n < 0 && !retryable()) return 1;
            if (n > 0) { start = 0; end = n; }
        }
        if (FD_ISSET(STDOUT_FILENO, &writers)) {
            ssize_t n = write(STDOUT_FILENO, output + start, end - start);
            if (n < 0 && (errno == EPIPE || errno == ECONNRESET)) return 0;
            if (n < 0 && !retryable()) return 1;
            if (n > 0) start += n;
        }
        if (FD_ISSET(master, &writers) && queued) {
            ssize_t n = write(master, pending, queued);
            if (n < 0 && errno == EIO) return 0;
            if (n < 0 && !retryable()) return 1;
            if (n > 0) {
                queued -= n;
                if (queued) memmove(pending, pending + n, queued);
            }
        }
    }
    return 0;
}

static void shutdownShell(pid_t shell, int master) {
    pid_t foreground = tcgetpgrp(master);
    for (int pass = 0; pass < 2; pass++) {
        int sig = pass ? SIGKILL : SIGHUP;
        // Only signal groups belonging to the new session, never the parent.
        if (foreground > 1 && foreground != shell && getsid(foreground) == shell)
            killpg(foreground, sig);
        if (getsid(shell) == shell) killpg(shell, sig);
        if (!pass) usleep(100000); // Let bash forward HUP to background jobs.
    }
    close(master);
    kill(shell, SIGKILL); // Also handles EOF racing forkpty's setsid.
    while (waitpid(shell, NULL, 0) == -1 && errno == EINTR) {}
}

int main(int argc, char **argv) {
    char cwd[PATH_MAX];
    if (argc != 2 || argv[1][0] != '/' || !getcwd(cwd, sizeof(cwd)) || strcmp(cwd, argv[1])) return 1;
    const char *home = getenv("HOME");
    char homeVar[PATH_MAX + 5];
    if (!home || home[0] != '/' || snprintf(homeVar, sizeof(homeVar), "HOME=%s", home) >= (int)sizeof(homeVar)) return 1;
    char exe[PATH_MAX], pathVar[PATH_MAX + 128] = "PATH=";
    uint32_t capacity = sizeof(exe);
    if (_NSGetExecutablePath(exe, &capacity) != 0) return 1;
    const char *suffix = "/bin/bridge-pty";
    size_t length = strlen(exe);
    if (length > strlen(suffix) && !strcmp(exe + length - strlen(suffix), suffix) &&
        exe[0] == '/' && !strchr(exe, ':')) {
        exe[length - strlen(suffix)] = '\0';
        strlcat(pathVar, exe, sizeof(pathVar));
        strlcat(pathVar, "/node/bin:", sizeof(pathVar));
    }
    strlcat(pathVar, "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin", sizeof(pathVar));
    char *const env[] = { homeVar, pathVar, "LANG=en_US.UTF-8", "TERM=xterm-256color",
        "SHELL=/bin/bash", "HISTFILE=/dev/null", "INPUTRC=/dev/null", "PS1=bridge$ ",
        "BASH_SILENCE_DEPRECATION_WARNING=1", NULL };
    char *const args[] = { "bash", "--noprofile", "--norc", "-i", NULL };
    struct winsize initial = { .ws_col = 100, .ws_row = 30 };
    int master;
    // No Objective-C calls in the forked child, even on exec failure.
    pid_t pid = forkpty(&master, NULL, NULL, &initial);
    if (pid < 0) return 1;
    if (!pid) {
        signal(SIGPIPE, SIG_DFL);
        execve("/bin/bash", args, env);
        _exit(127);
    }
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, stop);
    signal(SIGINT, stop);
    signal(SIGHUP, stop);
    int result = relay(master);
    shutdownShell(pid, master);
    return result;
}
