"""Apply to a disposable coturn 4.19.2 Linux source tree before building.

Send the authenticated temporary username and limit category only, once per
allocation, over a local socket. Never block or log a credential. The original
quota decisions and all packet handling stay in coturn.
"""
from pathlib import Path

header = Path('src/server/ns_turn_session.h')
engine = Path('src/apps/relay/ns_ioalib_engine_impl.c')
server = Path('src/server/ns_turn_server.c')
assert 'electerm_notice' not in header.read_text()
assert engine.read_text().count('if (nsz > max_bps) {') == 1
assert server.read_text().count('*err_code = 486;') == 2

Path('src/server/electerm_notice.h').write_text(r"""
#include <sys/un.h>
#include <unistd.h>

static void electerm_notice(ts_ur_super_session *ss, const char *kind) {
  if (ss->electerm_notified || !ss->username[0]) return;
  ss->electerm_notified = true;
  int prev = errno;
  const char *path = getenv("ELECTERM_NOTICE_SOCKET");
  struct sockaddr_un addr = {.sun_family = AF_UNIX};
  if (path && *path && strlen(path) < sizeof(addr.sun_path)) {
    strcpy(addr.sun_path, path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd >= 0) {
      if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
        char msg[STUN_MAX_USERNAME_SIZE + 40];
        int n = snprintf(msg, sizeof(msg), "%s %s", kind, (const char *)ss->username);
        if (n > 0 && (size_t)n < sizeof(msg)) send(fd, msg, n, MSG_NOSIGNAL);
      }
      close(fd);
    }
  }
  errno = prev;
}
""")
header.write_text(header.read_text().replace('struct _ts_ur_super_session {',
    'struct _ts_ur_super_session {\n  bool electerm_notified; // electerm_notice', 1))
engine.write_text(engine.read_text().replace('int ioa_socket_check_bandwidth(',
    '#include "electerm_notice.h"\nint ioa_socket_check_bandwidth(', 1)
    .replace('if (nsz > max_bps) {', 'if (nsz > max_bps) {\n        electerm_notice(s->session, "bandwidth");')
    .replace('if (bsz > max_bps) {', 'if (bsz > max_bps) {\n        electerm_notice(s->session, "bandwidth");'))
server.write_text(server.read_text().replace('static void dec_bps(',
    '#include "electerm_notice.h"\nstatic void dec_bps(', 1)
    .replace('*err_code = 486;', '*err_code = 486; electerm_notice(ss, "allocations");', 1)
    .replace('*reason = (const uint8_t *)"Allocation Bandwidth Quota Reached";',
             'electerm_notice(ss, "relayCapacity");\n              *reason = (const uint8_t *)"Allocation Bandwidth Quota Reached";')
    .replace('if (*err_code) {\n\n          if (!(*reason)) {\n            *reason = (const uint8_t *)"Cannot create relay endpoint(s)";',
             'if (*err_code) {\n          if (*err_code == 508) electerm_notice(ss, "relayCapacity");\n          if (!(*reason)) {\n            *reason = (const uint8_t *)"Cannot create relay endpoint(s)";'))
