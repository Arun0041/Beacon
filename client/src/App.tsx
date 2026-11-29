import { Navigate, Route, Routes } from "react-router-dom";
import Toaster from "./components/Toaster";

import FieldLayout from "./pages/field/FieldLayout";
import Home from "./pages/field/Home";
import MapView from "./pages/field/MapView";
import Chat from "./pages/field/Chat";
import Wiki from "./pages/field/Wiki";
import OfflineMap from "./pages/field/OfflineMap";
import Family from "./pages/field/Family";
import Missing from "./pages/field/Missing";
import Preparedness from "./pages/field/Preparedness";
import Volunteers from "./pages/dash/Volunteers";
import Recovery from "./pages/dash/Recovery";
import Analytics from "./pages/dash/Analytics";
import ResponderHome from "./pages/responder/ResponderHome";
import ResponderMissions from "./pages/responder/ResponderMissions";
import ResponderMissionDetail from "./pages/responder/ResponderMissionDetail";
import ResponderHazards from "./pages/responder/ResponderHazards";
import WikiGuide from "./pages/field/WikiGuide";
import Profile from "./pages/field/Profile";

import DashLayout from "./pages/dash/DashLayout";
import Overview from "./pages/dash/Overview";
import SosTable from "./pages/dash/SosTable";
import Hazards from "./pages/dash/Hazards";
import Shelters from "./pages/dash/Shelters";
import Incidents from "./pages/dash/Incidents";
import Audit from "./pages/dash/Audit";
import HazardVerify from "./pages/dash/HazardVerify";
import Teams from "./pages/dash/Teams";
import Missions from "./pages/dash/Missions";
import AlertsPage from "./pages/dash/Alerts";
import Relief from "./pages/dash/Relief";

export default function App() {
  return (
    <>
      <Routes>
        <Route element={<FieldLayout />}>
          <Route index element={<Home />} />
          <Route path="map" element={<MapView />} />
          <Route path="offline-map" element={<OfflineMap />} />
          <Route path="family" element={<Family />} />
          <Route path="missing" element={<Missing />} />
          <Route path="preparedness" element={<Preparedness />} />
          <Route path="chat" element={<Chat />} />
          <Route path="wiki" element={<Wiki />} />
          <Route path="wiki/:slug" element={<WikiGuide />} />
          <Route path="profile" element={<Profile />} />
        </Route>

        <Route path="/dashboard" element={<DashLayout />}>
          <Route index element={<Overview />} />
          <Route path="sos" element={<SosTable />} />
          <Route path="hazards" element={<Hazards />} />
          <Route path="shelters" element={<Shelters />} />
          <Route path="incidents" element={<Incidents />} />
          <Route path="hazards-verify" element={<HazardVerify />} />
          <Route path="teams" element={<Teams />} />
          <Route path="missions" element={<Missions />} />
          <Route path="alerts" element={<AlertsPage />} />
          <Route path="relief" element={<Relief />} />
          <Route path="volunteers" element={<Volunteers />} />
          <Route path="recovery" element={<Recovery />} />
          <Route path="analytics" element={<Analytics />} />
          <Route path="audit" element={<Audit />} />
        </Route>

        <Route path="/responder" element={<ResponderHome />} />
        <Route path="/responder/missions" element={<ResponderMissions />} />
        <Route path="/responder/missions/:id" element={<ResponderMissionDetail />} />
        <Route path="/responder/hazards" element={<ResponderHazards />} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <Toaster />
    </>
  );
}
