// The set of tools for the workflow, which people can switch off for a place. Data only.
import { agentTool } from '@earendil-works/pi-roam/v1';
import { toolSwitches } from '@earendil-works/pi-roam/v1/harness';
import { kitPlugin } from '../../../plugin.ts';

export const ROUTING_SWITCHES = ['route'] as const;
export const RoutingToolsKind = kitPlugin.thing('routing', toolSwitches(ROUTING_SWITCHES, 'Workflow'));
export const ROUTE_TOOL = agentTool(RoutingToolsKind.name, 'route');
