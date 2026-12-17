#!/usr/bin/env python3
"""Compile the shipped Atmosphère startup guard against the old and refreshed headers."""
from pathlib import Path
import argparse
import hashlib
import re
import subprocess
import tempfile


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("project", type=Path)
parser.add_argument("libnx", type=Path)
parser.add_argument("old_ref")
parser.add_argument("new_ref", nargs="?")
args = parser.parse_args()
args.project = args.project.resolve()
args.libnx = args.libnx.resolve()

prefix = "console/Atmosphere-libs/"
target_path = "libvapours/include/vapours/ams/ams_target_firmware.h"
types_path = "libstratosphere/include/stratosphere/hos/hos_types.hpp"
guard_path = "libstratosphere/source/hos/hos_version_api.cpp"
shim_path = "libstratosphere/source/init/init_libnx_shim.os.horizon.cpp"
shim_hos_path = "libstratosphere/source/hos/hos_stratosphere_api.cpp"


def read_source(ref, path):
    if ref is None:
        return (args.project / path).read_text()
    return subprocess.check_output(["git", "-C", args.project, "show", f"{ref}:{path}"]).decode()


def source(ref, path):
    return read_source(ref, prefix + path)


def guard(text):
    match = re.search(r"^    void InitializeVersionInternal\(bool allow_approximate\) \{\n.*?^    \}", text, re.M | re.S)
    assert match, "could not extract InitializeVersionInternal"
    return match.group()


def run(ref):
    target = source(ref, target_path)
    types = source(ref, types_path)
    api = source(ref, "libvapours/include/vapours/ams/ams_api_version.h")
    declared = re.search(r"^#define ATMOSPHERE_TARGET_FIRMWARE_CURRENT\s+ATMOSPHERE_TARGET_FIRMWARE_(\d+)_(\d+)_(\d+)$", target, re.M)
    assert declared, "missing current firmware declaration"
    max_version = ".".join(declared.groups())
    body = guard(source(ref, guard_path))
    module = read_source(ref, "console/ldn_mitm/source/ldnmitm_main.cpp")
    hook = re.search(r"^    void OnUnsupportedFirmware\(\) \{\n.*?^    \}", module, re.M | re.S)
    if hook:
        assert "WEAK_SYMBOL void OnUnsupportedFirmware();" in source(ref, guard_path)
        assert "::svcExitProcess();" in hook.group()
    launch = source(ref, shim_path)
    stratosphere = source(ref, shim_hos_path)
    assert (launch.index("::ams::hos::InitializeForStratosphere();") <
            launch.index("::ams::init::InitializeSystemModuleBeforeConstructors();") <
            launch.index("::ams::init::InitializeSystemModule();") < launch.index("::ams::Main();"))
    assert "hos::InitializeVersionInternal(CanAllowTemporaryApproximateVersion());" in stratosphere
    revision = subprocess.check_output(["git", "-C", args.project, "rev-parse", ref or "HEAD"], text=True).strip()
    if ref is None:
        revision += " + worktree"
    with tempfile.TemporaryDirectory(prefix="hos-guard-") as temp:
        work = Path(temp)
        (work / "ams_target_firmware.h").write_text(target)
        (work / "hos_types.hpp").write_text(types)
        (work / "ams_api_version.h").write_text(api)
        (work / "vapours.hpp").write_text(
            '#pragma once\n#include <cstdint>\nusing u32 = std::uint32_t;\n#include "ams_target_firmware.h"\n'
        )
        decl = "void OnUnsupportedFirmware() __attribute__((weak));" if hook else ""
        if hook:
            (work / "module.cpp").write_text(
                "struct CleanExit {}; [[noreturn]] void svcExitProcess() { throw CleanExit{}; }\n"
                "namespace ams::hos {\n" + hook.group() + "\n}\n"
            )
        subprocess.run(
            ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", args.libnx / "nx/include/switch",
             "-c", args.libnx / "nx/source/runtime/hosversion.c", "-o", work / "hosversion.o"],
            check=True,
        )
        for with_module in ([False, True] if hook else [False]):
            # Darwin cannot link an unresolved weak ELF symbol. Model that
            # missing optional hook as a null function pointer on the host.
            hook_decl = decl
            if hook and not with_module:
                hook_decl = "static void (*OnUnsupportedFirmware)() = nullptr;"
            probe = re.search(r"^        exosphere::ApiInfo GetExosphereApiInfo\(bool allow_approximate\) \{\n.*?^        \}",
                              source(ref, guard_path), re.M | re.S)
            assert probe
            (work / "guard.cpp").write_text(MOCKS + hook_decl + probe.group() + body + CASES)
            extra = [work / "module.cpp"] if with_module else []
            subprocess.run(
                ["c++", "-std=c++20", "-Wall", "-Wextra", "-Werror", "-I", work, "-I", args.libnx / "nx/include",
                 work / "guard.cpp", *extra, work / "hosversion.o", "-o", work / "test"],
                check=True,
            )
            print(f"source {revision} max={max_version} hook={with_module} "
                  f"guard_sha256={hashlib.sha256(body.encode()).hexdigest()}", flush=True)
            subprocess.run([work / "test", max_version, str(int(with_module))], check=True)
    return max_version, bool(hook)


MOCKS = r'''
#include <cassert>
#include <cstdio>
#include <mutex>
#include <string_view>
#include "hos_types.hpp"
#include "ams_api_version.h"
extern "C" {
#include <switch/runtime/hosversion.h>
}

#define ATMOSPHERE_OS_HORIZON 1
#define AMS_ABORT_UNLESS(expr) do { if (!(expr)) throw #expr; } while (false)

struct CleanExit {};
static bool optional_module;
namespace ams::hos {
struct ExosphereApiInfo {
    u32 firmware;
    u32 GetTargetFirmware() const { return firmware; }
};
static u32 mock_firmware;
static std::mutex g_hos_init_lock;
static Version g_hos_version;
static bool g_set_hos_version;

namespace exosphere { using ApiInfo = ExosphereApiInfo; }
namespace util { using BitPack64 = u32; }
struct TimeSpan {
    static TimeSpan FromMilliSeconds(int ms) { assert(ms == 25); return {}; }
    int GetNanoSeconds() const { return 25000000; }
};
static unsigned failures, reads, sleeps;
namespace svc { void SleepThread(int) { assert(++sleeps < 100); } }
#define R_SUCCEEDED(rc) ((rc) == 0)
static int GetExosphereApiInfo(exosphere::ApiInfo *out) {
    if (++reads <= failures) return 1;
    *out = {mock_firmware};
    return 0;
}
static int GetApproximateExosphereApiInfo(exosphere::ApiInfo *) { assert(false); return 1; }
static bool IsUnitTestProgramForSetVersion() { return false; }
'''

CASES = r'''
}

static void check(u32 major, u32 minor, u32 micro, bool should_accept) {
    using namespace ams::hos;
    mock_firmware = ATMOSPHERE_TARGET_FIRMWARE(major, minor, micro);
    g_hos_version = {};
    g_set_hos_version = false;
    hosversionSet(0);
    bool accepted = false, exited = false;
    try {
        InitializeVersionInternal(false);
        accepted = true;
    } catch (const CleanExit &) {
        exited = true;
    } catch (const char *expression) {
        assert(std::string_view(expression) == "is_safely_tryable_version");
    }
    assert(accepted == should_accept);
    assert(exited == (optional_module && !should_accept));
    assert(hosversionIsAtmosphere() == accepted);
    assert(hosversionGet() == (accepted ? MAKEHOSVERSION(major, minor, micro) : 0));
    std::printf("HOS %u.%u.%u -> %s\n", major, minor, micro,
                accepted ? "accepted and forwarded to libnx" :
                exited ? "clean module exit before services" : "startup guard rejected before libnx");
}

int main(int argc, char **argv) {
    using namespace ams::hos;
    assert(argc == 3);
    optional_module = std::string_view(argv[2]) == "1";
    const std::string_view maximum = argv[1];
    assert(maximum == "23.0.1" || maximum == "23.5.0" || maximum == "23.6.0");
    const bool supports_23_5 = maximum != "23.0.1";
    const bool supports_23_6 = maximum == "23.6.0";
    assert(Version_Max == ATMOSPHERE_TARGET_FIRMWARE(ATMOSPHERE_SUPPORTED_HOS_VERSION_MAJOR,
                                                    ATMOSPHERE_SUPPORTED_HOS_VERSION_MINOR,
                                                    ATMOSPHERE_SUPPORTED_HOS_VERSION_MICRO));
    if (supports_23_6) {
        assert(Version_Max == ATMOSPHERE_TARGET_FIRMWARE(23, 6, 0));
        assert(ATMOSPHERE_RELEASE_VERSION_MAJOR == 1 && ATMOSPHERE_RELEASE_VERSION_MINOR == 12 &&
               ATMOSPHERE_RELEASE_VERSION_MICRO == 3);
    }
    if (optional_module) {
        failures = 100;
        check(23, 6, 0, false);
        assert(reads == 80 && sleeps == 79);
        reads = sleeps = 0;
        failures = 3;
        check(23, 6, 0, true);
        assert(reads == 4 && sleeps == 3);
        check(0, 0, 0, false);
    }
    check(19, 0, 1, true);
    check(22, 5, 0, true);
    check(23, 0, 0, true);
    check(23, 0, 1, true);
    check(23, 0, 2, true);
    check(23, 5, 0, supports_23_5);
    check(23, 5, 1, supports_23_5);
    check(23, 6, 0, supports_23_6);
    check(23, 6, 1, supports_23_6);
    check(23, 7, 0, false);
    check(24, 0, 0, false);
}
'''

assert subprocess.check_output(["git", "-C", args.libnx, "rev-parse", "HEAD"], text=True).strip() == "b156b4774fb2df7b93402169509266da7547fc4c"
assert not subprocess.check_output(["git", "-C", args.libnx, "status", "--porcelain", "--untracked-files=no"], text=True).strip()
old_max, old_hook = run(args.old_ref)
new_max, new_hook = run(args.new_ref)
assert old_max in ("23.0.1", "23.5.0"), "expected a pre-23.6 baseline"
assert new_max == "23.6.0" or (args.new_ref and old_max == "23.0.1" and new_max == "23.5.0")
if new_max == "23.6.0":
    assert new_hook and not old_hook, "the new module must provide the clean-exit policy"
print("PASS: the version check runs before services and follows the linked module policy.")
print("Scope: host mocks the Exosphere response and fatal handling, and compiles the pinned libnx version API. Hardware boot and IPC require a physical Switch.")
