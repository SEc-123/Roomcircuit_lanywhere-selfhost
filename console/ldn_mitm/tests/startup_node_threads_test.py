#!/usr/bin/env python3
"""Exercise the real bootstrap and post-accept pool with limited slots and concurrent dispatch."""
from pathlib import Path
import importlib.util
import os
import shlex
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('extract', Path(__file__).with_name('discovery_route_test.py'))
extract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extract)
main = (root / 'console/ldn_mitm/source/ldnmitm_main.cpp').read_text()
relay = (root / 'console/ldn_mitm/source/lanywhere_relay.cpp').read_text()
constants = main[main.index('const s32 ThreadPriority'):main.index('alignas(os::MemoryPageSize) u8 g_thread_stack')]
note = main[main.index('thread_local bool g_expand_after_accept'):main.index('Result ServerManager::OnNeedsToAccept')]
accept = extract.function(main, 'Result ServerManager::OnNeedsToAccept')
pool = main[main.index('std::atomic<size_t> g_extra_worker_count'):main.index('\n        }\n\n    }\n\n    namespace init')]
assert accept.count('NoteGameSession(rc, client_info);') == 2
assert accept.count('AcceptMitmImpl(') == 2
for branch in accept.split('AcceptMitmImpl(')[1:]:
    assert branch.index('NoteGameSession(rc, client_info);') < branch.index('RecoverAcceptFailure(')
assert 'NoteGameSession' not in accept.split('AcceptMitmImpl(')[0]
catalog = extract.function(relay, 'void RequestCatalogRefresh() {')
retry = extract.function(relay, 'void StartPreferenceRetry() {')
initialize = extract.function(relay, 'void InitializeNodeSelection() {')
start = extract.function(main, 'void Main()')
init = extract.function(main, 'void InitializeSystemModule()')
require = extract.function(main, 'void RequireStartupService(Result rc)')
assert 'InitializeNodeSelection()' not in start
assert init.count('RequireStartupService(') == 4 and start.count('RequireStartupService(') == 4
assert start.index('os::CreateThread(') < start.index('RegisterMitmServer<') < start.index('os::StartThread(')
assert 'R_ABORT_UNLESS' not in init + start
code = r'''
#include <atomic>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <mutex>
#include <thread>
#include <chrono>
#include <cstdlib>
using u8=uint8_t; using u32=uint32_t; using u64=uint64_t; using s32=int; using Result=int;
#define R_FAILED(r) ((r)!=0)
#define R_ABORT_UNLESS(r) assert((r)==0)
#define R_SUCCEEDED(r) ((r)==0)
struct ModuleExit {};
[[noreturn]] void svcExitProcess() { throw ModuleExit{}; }
''' + require + '\n' + constants + r'''
namespace os {
struct ThreadType{std::thread native; void(*fn)(void*)=nullptr; bool started=false, waited=false;}; using SdkMutex=std::mutex;
static std::atomic<unsigned> attempts{},optional{},started{},waited{};
static Result CreateThread(ThreadType *, void(*)(void*), void *, void *, size_t, s32);
static void SetThreadNamePointer(ThreadType*,const char*) {}
static void StartThread(ThreadType*);
static void WaitThread(ThreadType*);
static void DestroyThread(ThreadType*) {}
}
static_assert(BootThreads==6 && TotalThreads==12);
static u8 g_extra_thread_stacks[NumExtraThreads][ThreadStackSize], g_catalog_stack[16384], g_retry_stack[16384];
static os::ThreadType g_extra_threads[NumExtraThreads],g_catalog_thread,g_retry_thread;
static std::mutex g_catalog_thread_lock,g_retry_lifecycle_lock;
static std::mutex g_lock;
static u64 g_manual_host_generation=0;
static constexpr u32 NodeHostUnavailable=2, NODE_ID_INVALID=UINT32_MAX;
static u32 g_selected_status=NodeHostUnavailable,g_host_node=0;
static std::atomic<bool> g_catalog_running{false},g_retry_running{false};
static std::atomic<u64> g_host_preference_generation{1};
static bool g_catalog_created=false,g_retry_created=false,g_retry_requested=false;
static u64 g_catalog_next_refresh=0;
static u64 SelectionNowMs(){return 100;}
static void CatalogRefreshWorker(void*){}
static void PreferenceRetryWorker(void*){}
namespace sm { struct MitmProcessInfo { bool program_id; }; }
namespace ncm { static bool IsApplicationId(bool application) { return application; } }
''' + note + r'''
enum Scenario { Idle, Reject, Game, BootFailure, Recover, GrowFailure, Retry, Concurrent };
static Scenario test;
static unsigned fail_at;
static thread_local int worker = -1;
static thread_local unsigned dispatch;
static thread_local bool in_accept;
static std::atomic<bool> joining{}, growing{}, second_returned{};
static void await(const std::atomic<bool>& flag) {
    const auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(3);
    while (!flag.load()) { assert(std::chrono::steady_clock::now()<deadline); std::this_thread::yield(); }
}
struct ServerManager {
    int *WaitSignaled() {
        static int holder;
        if (test==Concurrent) {
            if (worker==0 && !dispatch) { await(joining); return &holder; }
            if (worker==1 && !dispatch) { await(growing); return &holder; }
            if (worker==1) second_returned=true;
            return nullptr;
        }
        if (worker!=-1 || test==Idle || test==BootFailure) return nullptr;
        const unsigned events=(test==Reject ? 3 : (test==Retry ? 2 : 1));
        return dispatch<events ? &holder : nullptr;
    }
    Result Process(int*) {
        assert(!g_expand_after_accept);
        in_accept=true;
        ++dispatch;
        if (test==Reject) {
            if (dispatch==1) NoteGameSession(0,{false});  // System LDN.
            if (dispatch==2) NoteGameSession(1,{true});   // Failed accept recovered as success.
            // Control port on the third pass.
        } else {
            if (test==Retry && dispatch==2) assert(os::started==fail_at-1 && os::attempts==fail_at);
            NoteGameSession(0,{true});
        }
        in_accept=false;
        return 0;
    }
} g_server_manager;
namespace os {
static Result CreateThread(ThreadType *thread,void(*fn)(void*),void*,void* stack,size_t size,s32 priority){
    assert(!in_accept);
    if (thread==&g_catalog_thread || thread==&g_retry_thread) {
        assert(attempts==((test==BootFailure||test==Recover) ? fail_at : BootThreads-1));
        ++optional;
        return 1;
    }
    const size_t i=thread-g_extra_threads;
    assert(i<NumExtraThreads && !thread->fn && !thread->started);
    assert(stack==g_extra_thread_stacks[i] && size==ThreadStackSize && priority==ThreadPriority);
    if (optional) {
        assert(optional==2 && dispatch>0 && !g_expand_after_accept);
        if (test==Concurrent && i==BootThreads-1) {
            assert(worker==0);
            growing=true;
            await(second_returned);  // A different accepted session cannot wait for this grower.
        }
    }
    const unsigned attempt=++attempts;
    if (attempt==fail_at) return 1;
    thread->fn=fn;
    return 0;
}
static void StartThread(ThreadType *thread) {
    assert(optional==2 && thread->fn && !thread->started && !thread->waited);
    thread->started=true;
    ++started;
    thread->native=std::thread([thread]{
        worker=static_cast<int>(thread-g_extra_threads);
        thread->fn(nullptr);
    });
}
static void WaitThread(ThreadType *thread) {
    assert(thread->started && !thread->waited && thread->native.joinable());
    joining=true;
    thread->native.join();
    thread->waited=true;
    ++waited;
}
}
''' + catalog + '\n' + retry + r'''
static void RestoreHostPreference(){StartPreferenceRetry();}
namespace mitm::lanywhere {
''' + initialize + r'''
}
''' + pool + r'''
int main(int argc,char **argv){
    RequireStartupService(0);
    try {
        RequireStartupService(1);
        assert(false);
    } catch (const ModuleExit &) {}
    assert(argc==3);
    test=static_cast<Scenario>(std::atoi(argv[1]));
    fail_at=std::atoi(argv[2]);
    ProcessForServerOnAllThreads(nullptr);
    unsigned expected=NumExtraThreads;
    if (test==Idle || test==Reject) expected=BootThreads-1;
    if (test==BootFailure || test==GrowFailure) expected=fail_at-1;
    assert(os::attempts==expected+(fail_at ? 1u : 0u));
    assert(os::optional==2 && os::started==expected && os::waited==expected);
    for (size_t i=0;i<NumExtraThreads;++i) {
        assert(g_extra_threads[i].started==(i<expected));
        assert(g_extra_threads[i].waited==(i<expected));
    }
    assert(!g_retry_running&&!g_retry_created&&!g_catalog_running&&!g_catalog_created);
    if (test==Concurrent) assert(growing && second_returned);
}
'''
with tempfile.TemporaryDirectory(prefix='rc-startup-threads-') as directory:
    path = Path(directory)
    (path / 'test.cpp').write_text(code)
    subprocess.run(shlex.split(os.environ.get('CXX', 'c++')) + ['-std=c++20', '-Wall', '-Wextra', '-Werror',
                   '-pthread', str(path / 'test.cpp'), '-o', str(path / 'test')], check=True)
    scenarios = [(0, 0), (1, 0), (2, 0), (7, 0)]
    scenarios += [(case, slot) for slot in range(1, 6) for case in (3, 4)]
    scenarios += [(case, slot) for slot in range(6, 12) for case in (5, 6)]
    for scenario, failed_attempt in scenarios:
        subprocess.run([str(path / 'test'), str(scenario), str(failed_attempt)], check=True, timeout=10)
    print('PASS 6 boot / 12 game workers, rejected and system sessions, optional ordering, '
          'all 11 failure slots with retry, concurrent growth during teardown and exact joins')
