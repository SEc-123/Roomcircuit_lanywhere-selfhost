// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include <switch.h>
#include <switch/sf/tipc.h>

/* The module can safely opt out at boot. Never wait on an absent service,
 * including during post-update confirmation or when opening a list session. */
typedef enum { RoomCircuitModuleUnknown, RoomCircuitModuleAbsent, RoomCircuitModulePresent } RoomCircuitModuleStatus;

static inline RoomCircuitModuleStatus roomcircuit_module_status(void)
{
    u8 present = 0;
    const SmServiceName name = smEncodeName("lanywhr");
    if (R_FAILED(tipcDispatchInOut(smGetServiceSessionTipc(), 65100, name, present)) || present > 1)
        return RoomCircuitModuleUnknown;
    return present ? RoomCircuitModulePresent : RoomCircuitModuleAbsent;
}

static inline bool roomcircuit_open_module(Service *service)
{
    return roomcircuit_module_status() == RoomCircuitModulePresent && R_SUCCEEDED(smGetService(service, "lanywhr"));
}
