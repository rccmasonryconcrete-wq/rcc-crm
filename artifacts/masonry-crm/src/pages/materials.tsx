import { useState } from "react";
import { useListMaterials, useCreateMaterial, useDeleteMaterial, getListMaterialsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from "@/components/ui/dialog";
import { Plus, Trash2, Package } from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { motion } from "framer-motion";

const materialSchema = z.object({
  name: z.string().min(1, "materials.nameRequired"),
  category: z.string().default("concrete"),
  unit: z.string().default("yard"),
  unitCost: z.coerce.number().min(0),
  quantity: z.coerce.number().default(0),
  supplier: z.string().optional()
});

type MaterialFormValues = z.infer<typeof materialSchema>;

export default function Materials() {
  const t = useT();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const queryClient = useQueryClient();
  
  const { data: materials, isLoading } = useListMaterials();
  const createMutation = useCreateMaterial();
  const deleteMutation = useDeleteMaterial();

  const form = useForm<MaterialFormValues>({
    resolver: zodResolver(materialSchema),
    defaultValues: { name: "", category: "concrete", unit: "yard", unitCost: 0, quantity: 0, supplier: "" }
  });

  const onSubmit = (data: MaterialFormValues) => {
    createMutation.mutate({ data }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListMaterialsQueryKey() });
        setIsDialogOpen(false);
        form.reset();
      }
    });
  };

  const handleDelete = (id: number) => {
    if (confirm(t("materials.deleteConfirm"))) {
      deleteMutation.mutate({ id }, {
        onSuccess: () => queryClient.invalidateQueries({ queryKey: getListMaterialsQueryKey() })
      });
    }
  };

  const { formatCurrency } = useLocaleFormatters();

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader title={t("page.materials.title")} description={t("page.materials.desc")}>
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button onClick={() => form.reset()} className="bg-primary hover:bg-primary/90 text-white rounded-xl">
              <Plus className="mr-2 h-4 w-4" /> {t("materials.add")}
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[500px] rounded-2xl p-6 border-border/50 shadow-2xl max-h-[90vh] overflow-y-auto">
            <DialogHeader className="mb-4">
              <DialogTitle className="text-2xl font-display">{t("materials.newTitle")}</DialogTitle>
            </DialogHeader>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("materials.nameLabel")}</label>
                <Input {...form.register("name")} className="bg-background rounded-xl h-11" placeholder={t("materials.namePlaceholder")} />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("form.category")}</label>
                  <Select onValueChange={(val) => form.setValue("category", val)} defaultValue="concrete">
                    <SelectTrigger className="bg-background rounded-xl h-11"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="concrete">{t("materials.cat.concrete")}</SelectItem>
                      <SelectItem value="block">{t("materials.cat.block")}</SelectItem>
                      <SelectItem value="rebar">{t("materials.cat.rebar")}</SelectItem>
                      <SelectItem value="aggregate">{t("materials.cat.aggregate")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("materials.unit")}</label>
                  <Select onValueChange={(val) => form.setValue("unit", val)} defaultValue="yard">
                    <SelectTrigger className="bg-background rounded-xl h-11"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="yard">{t("materials.unit.yard")}</SelectItem>
                      <SelectItem value="ton">{t("materials.unit.ton")}</SelectItem>
                      <SelectItem value="bag">{t("materials.unit.bag")}</SelectItem>
                      <SelectItem value="each">{t("materials.unit.each")}</SelectItem>
                      <SelectItem value="ft">{t("materials.unit.ft")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("materials.unitCost")}</label>
                  <Input type="number" step="0.01" {...form.register("unitCost")} className="bg-background rounded-xl h-11" />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("materials.qtyOnHand")}</label>
                  <Input type="number" {...form.register("quantity")} className="bg-background rounded-xl h-11" />
                </div>
              </div>
              <DialogFooter className="pt-4">
                <Button type="submit" disabled={createMutation.isPending} className="w-full rounded-xl h-11 bg-primary">{t("materials.save")}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </PageHeader>

      <div className="bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden">
        <div className="overflow-x-auto">
        <Table className="min-w-[560px]">
          <TableHeader className="bg-muted/30">
            <TableRow>
              <TableHead className="font-semibold text-foreground py-4">{t("materials.col.item")}</TableHead>
              <TableHead className="font-semibold text-foreground">{t("form.category")}</TableHead>
              <TableHead className="font-semibold text-foreground text-right">{t("materials.col.costPerUnit")}</TableHead>
              <TableHead className="font-semibold text-foreground text-right">{t("materials.col.inStock")}</TableHead>
              <TableHead className="w-[60px]"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={5} className="h-32 text-center">{t("common.loading")}</TableCell></TableRow>
            ) : materials?.length === 0 ? (
              <TableRow><TableCell colSpan={5} className="h-32 text-center text-muted-foreground">{t("materials.empty")}</TableCell></TableRow>
            ) : (
              materials?.map((mat) => (
                <TableRow key={mat.id} className="hover:bg-muted/20 border-border/50">
                  <TableCell className="py-4">
                    <div className="font-semibold flex items-center gap-2">
                      <Package className="h-4 w-4 text-muted-foreground" /> {mat.name}
                    </div>
                  </TableCell>
                  <TableCell><Badge variant="secondary" className="capitalize">{mat.category}</Badge></TableCell>
                  <TableCell className="text-right font-medium">{formatCurrency(mat.unitCost)} / {mat.unit}</TableCell>
                  <TableCell className="text-right">
                    <span className={`px-2 py-1 rounded text-sm ${mat.quantity < 10 ? 'bg-destructive/10 text-destructive' : 'bg-muted'}`}>
                      {mat.quantity} {mat.unit}s
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive" onClick={() => handleDelete(mat.id)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        </div>
      </div>
    </motion.div>
  );
}
