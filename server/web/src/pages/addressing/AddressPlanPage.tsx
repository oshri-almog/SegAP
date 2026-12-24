/* The address plan on its own page, for everyone (admins also find it in Admin → Settings). */
import { PageHeader } from "../../components/common";
import { AddressPlanPanel } from "./AddressPlanPanel";

export function AddressPlanPage() {
  return (
    <>
      <PageHeader title="Address plan" subtitle="Each SegAP phone and router numbers its networks from its own block of the server's pool." />
      <AddressPlanPanel />
    </>
  );
}
