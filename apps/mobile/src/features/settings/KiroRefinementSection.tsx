import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { makeKiroMcpActions, makeKiroResourceActions } from "@t3tools/client-runtime/kiro-actions";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { KiroMcpStatus } from "@t3tools/contracts/kiroMcp";
import type { KiroPowersState } from "@t3tools/contracts/kiroPowers";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react-native";
import { useContext, useMemo, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { useProjects, useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { KiroMcpPanel } from "../threads/KiroMcpPanel";
import { KiroPowersPanel } from "../threads/KiroPowersPanel";
import { KiroMemoryPanel } from "./KiroMemoryPanel";
import { KiroSpecsPanel } from "./KiroSpecsPanel";

type Panel = "specs" | "powers" | "memory" | "mcp";

export function KiroRefinementSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === props.environmentId);
  const [selected, setSelected] = useState<ProjectId | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const project = projects.find((item) => item.id === selected) ?? projects[0];
  const panelLabels = {
    specs: gt`Specs`,
    powers: gt`Powers`,
    memory: gt`Memory`,
    mcp: gt`MCP servers`,
  };
  return (
    <View className="gap-3 p-4">
      <Text className="font-t3-medium text-foreground">
        <T>Kiro workspace</T>
      </Text>
      {project ? (
        <>
          <Menu
            title={gt`Kiro project`}
            actions={projects.map((item) => ({
              id: item.id,
              title: item.title,
              state: item.id === project.id ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => {
              const next = projects.find((item) => item.id === nativeEvent.event);
              if (next) setSelected(next.id);
            }}
          >
            <ControlPill label={project.title} accessibilityLabel={gt`Choose Kiro project`} />
          </Menu>
          <View className="flex-row flex-wrap gap-2">
            {(["specs", "powers", "memory", "mcp"] as const).map((item) => (
              <Button
                key={item}
                label={panelLabels[item]}
                tone={panel === item ? "primary" : "secondary"}
                onPress={() => setPanel(panel === item ? null : item)}
              />
            ))}
          </View>
          {panel ? (
            <KiroResourcePanel
              key={`${props.environmentId}:${props.instanceId}:${project.id}:${panel}`}
              {...props}
              projectId={project.id}
              cwd={project.workspaceRoot}
              panel={panel}
            />
          ) : null}
        </>
      ) : (
        <Text className="text-foreground-muted">
          <T>Add a project on this environment to manage its Kiro resources.</T>
        </Text>
      )}
    </View>
  );
}

function KiroResourcePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly panel: Panel;
}) {
  const registry = useContext(RegistryContext);
  const actions = useMemo(
    () =>
      makeKiroResourceActions({
        registry,
        commands: serverEnvironment,
        environmentId: props.environmentId,
        instanceId: props.instanceId,
        projectId: props.projectId,
      }),
    [registry, props.environmentId, props.instanceId, props.projectId],
  );
  const canManage = useAtomValue(
    serverEnvironment.kiroPowersInstall.permissionAtom(props.environmentId),
  );
  const [powers, setPowers] = useState<KiroPowersState>({
    reported: false,
    canInstall: false,
    powers: [],
  });
  const refresh = useMemo(
    () => async () => {
      setPowers(await actions.powers.list());
    },
    [actions],
  );
  if (props.panel === "memory")
    return <KiroMemoryPanel actions={actions.memory} canManage={canManage} />;
  if (props.panel === "specs")
    return (
      <KiroSpecsPanel
        environmentId={props.environmentId}
        projectId={props.projectId}
        cwd={props.cwd}
      />
    );
  if (props.panel === "mcp") return <KiroSessionMcp {...props} />;
  return (
    <KiroPowersPanel
      state={powers}
      canManage={canManage}
      refresh={refresh}
      install={actions.powers.install}
      remove={actions.powers.remove}
    />
  );
}

function KiroSessionMcp(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const threads = useThreadShells().filter(
    (thread) =>
      thread.environmentId === props.environmentId &&
      thread.projectId === props.projectId &&
      thread.modelSelection.instanceId === props.instanceId,
  );
  const [selected, setSelected] = useState<ThreadId | null>(null);
  const thread = threads.find((item) => item.id === selected) ?? threads[0];
  if (!thread)
    return (
      <Text className="text-foreground-muted">
        <T>Start a Kiro conversation in this project to inspect its MCP servers.</T>
      </Text>
    );
  return (
    <View className="gap-3">
      <Menu
        title={gt`Kiro conversation`}
        actions={threads.map((item) => ({
          id: item.id,
          title: item.title,
          state: item.id === thread.id ? "on" : "off",
        }))}
        onPressAction={({ nativeEvent }) => {
          const next = threads.find((item) => item.id === nativeEvent.event);
          if (next) setSelected(next.id);
        }}
      >
        <ControlPill label={thread.title} accessibilityLabel={gt`Choose Kiro conversation`} />
      </Menu>
      <KiroMcpStatusSection
        key={thread.id}
        environmentId={props.environmentId}
        threadId={thread.id}
      />
    </View>
  );
}

function KiroMcpStatusSection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const registry = useContext(RegistryContext);
  const actions = useMemo(
    () =>
      makeKiroMcpActions({
        registry,
        commands: serverEnvironment,
        environmentId: props.environmentId,
        threadId: props.threadId,
      }),
    [registry, props.environmentId, props.threadId],
  );
  const canManage = useAtomValue(
    serverEnvironment.kiroMcpStatus.permissionAtom(props.environmentId),
  );
  const [status, setStatus] = useState<KiroMcpStatus>({
    reported: false,
    canSignIn: false,
    busy: false,
    servers: [],
    attempt: null,
  });
  const refresh = useMemo(() => async () => setStatus(await actions.getStatus()), [actions]);
  return <KiroMcpPanel status={status} canManage={canManage} refresh={refresh} />;
}
